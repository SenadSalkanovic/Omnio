import { EncryptionMigrationError, recoverFileMigrations } from "./libraryMigration.js";
import { initializeMediaUploadStorage, mediaUploadStorage } from "./mediaUploadStorage.js";
import { LibraryLockedError } from "./libraryKeys.js";
import cors, { type CorsOptions } from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import fsp from "node:fs/promises";
import path from "node:path";
import multer from "multer";
import "./db.js";
import {
  adminPassword,
  adminUsername,
  appUpdateMaxBytes,
  appUpdateRoot,
  corsOrigins,
  dataRoot,
  defaultAdminPassword,
  defaultJwtSecret,
  directUploadMaxFileSizeBytes,
  driveRoot,
  driveUploadRoot,
  jwtSecret,
  originalsRoot,
  production,
  thumbsRoot,
  temporaryShareOrigin,
  uploadTmpRoot,
  webRoot,
} from "./config.js";
import { renderBrandedHtml } from "./branding.js";
import { localOnly, requireAllowedDevice, requireHttpsInProduction, requireUser } from "./auth.js";
import { createAdminRouter } from "./routes/admin.js";
import { createAuthRouter } from "./routes/auth.js";
import { createDeviceRequestRouter } from "./routes/deviceRequests.js";
import { createAlbumRouter } from "./routes/albums.js";
import { createAppRouter } from "./routes/app.js";
import { createDriveRouter } from "./routes/drive.js";
import { createMediaRouter } from "./routes/media.js";
import { createPeopleRouter, createSearchRouter } from "./routes/search.js";
import { createShareRouter } from "./routes/share.js";
import { createTemporaryShareRouter, initializeTemporaryShares, sweepTemporaryShares } from "./temporaryShares.js";
import { runIndexer } from "./mlIndexer.js";
import { isLocalOrigin } from "./origins.js";
import { apiRateLimit, securityHeaders } from "./security.js";
import { getFfmpegStatus } from "./mediaIngest.js";
import { backfillVideoDerivatives } from "./videoBackfill.js";

const host = process.env.API_HOST || "127.0.0.1";
const publicBind = host === "0.0.0.0" || host === "::" || host === "";

if ((production || publicBind) && (!process.env.JWT_SECRET || jwtSecret === defaultJwtSecret)) {
  throw new Error("JWT_SECRET must be set to a strong secret in production or public API binds.");
}
if ((production || publicBind) && (!process.env.ADMIN_PASSWORD || adminPassword === defaultAdminPassword)) {
  throw new Error("ADMIN_PASSWORD must be set to a strong password in production or public API binds.");
}
if (production) {
  await fsp.access(path.join(webRoot, "index.html")).catch(() => {
    throw new Error("Production web assets are missing. Run npm run build:web before starting the server.");
  });
}
if (publicBind) {
  console.warn(
    "WARNING: API_HOST binds to all interfaces. Prefer API_HOST=127.0.0.1 and expose the app only through the HTTPS reverse proxy.",
  );
}

await fsp.mkdir(dataRoot, { recursive: true });
await fsp.mkdir(originalsRoot, { recursive: true });
await fsp.mkdir(thumbsRoot, { recursive: true });
await fsp.mkdir(driveRoot, { recursive: true });
await fsp.mkdir(driveUploadRoot, { recursive: true });
await fsp.mkdir(uploadTmpRoot, { recursive: true });
await fsp.mkdir(appUpdateRoot, { recursive: true });
await initializeMediaUploadStorage();

await initializeTemporaryShares().catch(() =>
  console.warn("Temporary sharing disabled: install/configure its isolated storage and reader first."),
);
setInterval(() => {
  void sweepTemporaryShares().catch(() => console.error("Temporary share cleanup failed; will retry."));
}, 60_000).unref();

export const app = express();
const uploadLimits = {
  fileSize: directUploadMaxFileSizeBytes,
  fieldNameSize: 64,
  fieldSize: 16 * 1024,
  fields: 10,
  files: 1,
  parts: 12,
  headerPairs: 50,
};
// Disk storage so uploads of any size stream to disk instead of RAM.
const uploadStorage = multer.diskStorage({ destination: uploadTmpRoot });
const mediaUpload = multer({
  storage: mediaUploadStorage,
  limits: uploadLimits,
});
const apkUpload = multer({
  storage: uploadStorage,
  limits: { ...uploadLimits, fileSize: appUpdateMaxBytes },
});
const corsOptions: CorsOptions = {
  origin(origin, callback) {
    if (origin === temporaryShareOrigin) return callback(null, false);
    if (!origin || !production || corsOrigins.includes(origin) || isLocalOrigin(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Authorization",
    "Content-Type",
    "X-Device-Id",
    "X-Chunk-Offset",
    "X-Share-Token",
    "X-Album-Token",
    "Range",
  ],
  exposedHeaders: ["Accept-Ranges", "Content-Length", "Content-Range"],
  maxAge: 600,
};

// Trust only the loopback reverse proxy (Caddy). A client connecting to the
// port directly is never trusted, so it cannot spoof X-Forwarded-For to
// rotate its rate-limit identity or fake X-Forwarded-Proto.
app.set("trust proxy", "loopback");
app.disable("x-powered-by");
app.use(securityHeaders);
app.use(requireHttpsInProduction);
app.use(cors(corsOptions));

// Every path, not only the two API prefixes: the web app, the shared-album
// page and the SPA fallback are served from here too, and had no cap at all.
// The exemption lookups inside only run for requests that carry the headers,
// so a flood of plain asset requests goes straight to the counter.
app.use(apiRateLimit);
app.use(express.json({ limit: "2mb" }));
app.use("/api/device-requests", createDeviceRequestRouter());
// External shared-album access: token-scoped, so it bypasses the device
// allowlist (mounted before requireAllowedDevice, like device-requests).
app.use("/api/share", createShareRouter(mediaUpload));
app.use("/api", requireAllowedDevice);
app.use("/api", createAuthRouter());
// Before the media router, so /api/media/search is not read as a media id.
app.use("/api/media/search", requireUser, createSearchRouter());
app.use("/api/people", requireUser, createPeopleRouter());
app.use("/api/media", requireUser, createMediaRouter(mediaUpload));
app.use("/api/drive", requireUser, createDriveRouter());
app.use("/api/albums", requireUser, createAlbumRouter(mediaUpload));
app.use("/api/temporary-shares", requireUser, createTemporaryShareRouter());
app.use("/api/app", requireUser, createAppRouter());
// localOnly is on every admin route already; repeating it at the mount means a
// route added without it is still not reachable from the network.
app.use("/admin-api", localOnly, createAdminRouter(apkUpload));

async function sendBranded(res: Response, filePath: string) {
  const html = await fsp.readFile(filePath, "utf8");
  res.type("html").send(renderBrandedHtml(html));
}

// Shared-album PWA entry: /a (and /a#token) serves the outsider page.
app.get("/a", (_req, res) => sendBranded(res, path.join(webRoot, "share.html")));
// index: false only stops the "/" directory-index fallback — a literal
// GET /index.html is an exact filename match and express.static would still
// serve it raw. Register the branded route explicitly, before the static
// middleware, so it wins.
app.get("/index.html", (_req, res) => sendBranded(res, path.join(webRoot, "index.html")));
app.use(express.static(webRoot, { index: false }));
app.use((req, res, next) => {
  if (req.method === "GET") {
    return sendBranded(res, path.join(webRoot, "index.html"));
  }
  return next();
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof EncryptionMigrationError) return res.status(409).json({ error: error.message });
  if (error instanceof LibraryLockedError) return res.status(503).json({ error: error.message });
  if (error instanceof multer.MulterError) {
    const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(status).json({ error: uploadLimitMessage(error.code) });
  }
  if (error instanceof SyntaxError) {
    return res.status(400).json({ error: "Invalid JSON body." });
  }
  console.error(error);
  const message = production
    ? "Unexpected server error."
    : error instanceof Error
      ? error.message
      : "Unexpected server error.";
  return res.status(500).json({ error: message });
});

const port = Number(process.env.API_PORT || 4000);
export const apiServer = app.listen(port, host, () => {
  console.log(`Gallery API and web app: http://${host}:${port}`);
  console.log(`Admin username: ${adminUsername}`);
  if (adminPassword === defaultAdminPassword) {
    console.log("Development admin password uses the default value.");
  }
  // Sequenced, not parallel: both are CPU-bound, and a cold boot with a large
  // library would otherwise have ffmpeg and ONNX fighting for the same cores.
  // Caught, not floating: an unhandled rejection here (a transcode failure, or
  // the indexer racing a deleted row into a foreign-key error) exits the whole
  // server. Background work failing must not take the API down with it.
  void recoverFileMigrations().catch(() => console.error("Could not resume encryption migration."));
  void getFfmpegStatus()
    .then((status) => {
      if (!status.available) {
        console.warn(
          `FFmpeg is unavailable (${status.command}). Videos are kept, but posters and previews are disabled. ` +
            "Install FFmpeg or set FFMPEG_PATH, then restart.",
        );
        return;
      }
      console.log(status.version);
      if (!status.previewAvailable) {
        console.warn("FFmpeg has no libx264/AAC encoder. Video posters work, but browser previews are disabled.");
      }
      return backfillVideoDerivatives();
    })
    .then(runIndexer)
    .catch((error) => console.error("Background media jobs stopped:", error));
});

function uploadLimitMessage(code: string) {
  if (code === "LIMIT_FILE_SIZE") return "Uploaded file is too large.";
  if (code === "LIMIT_FILE_COUNT") return "Only one file can be uploaded at a time.";
  if (code === "LIMIT_FIELD_COUNT" || code === "LIMIT_PART_COUNT") return "Upload has too many fields.";
  if (code === "LIMIT_FIELD_KEY") return "Upload field name is too long.";
  if (code === "LIMIT_FIELD_VALUE") return "Upload field value is too long.";
  return "Invalid upload.";
}
