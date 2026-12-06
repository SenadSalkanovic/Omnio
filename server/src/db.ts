import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { databasePath } from "./config.js";
import type { SqlValue } from "./types.js";

fs.mkdirSync(path.dirname(databasePath), { recursive: true });
backupBeforeNativeOpen();

export const db = new Database(databasePath);

db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("foreign_keys = ON");
db.pragma("synchronous = NORMAL");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  passwordHash TEXT NOT NULL,
  mustChangePassword INTEGER NOT NULL DEFAULT 0,
  quotaBytes INTEGER NOT NULL,
  storageRoot TEXT,
  createdAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS temporary_shares (
  id TEXT PRIMARY KEY,
  ownerUserId TEXT NOT NULL,
  token TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('preparing', 'ready', 'failed', 'revoked', 'expired')),
  sizeBytes INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER,
  error TEXT,
  FOREIGN KEY(ownerUserId) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_temporary_shares_owner ON temporary_shares(ownerUserId);

CREATE TABLE IF NOT EXISTS media_items (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  mediaType TEXT NOT NULL,
  originalName TEXT NOT NULL,
  mimeType TEXT NOT NULL,
  sizeBytes INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  takenAt TEXT,
  uploadedAt TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  favorite INTEGER NOT NULL DEFAULT 0,
  storagePath TEXT NOT NULL,
  thumbnailPath TEXT NOT NULL,
  FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_media_items_user_uploaded
ON media_items(userId, uploadedAt DESC);

CREATE TABLE IF NOT EXISTS allowed_devices (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_requests (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  deviceName TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  userAgent TEXT NOT NULL DEFAULT '',
  locale TEXT NOT NULL DEFAULT '',
  timeZone TEXT NOT NULL DEFAULT '',
  screenSize TEXT NOT NULL DEFAULT '',
  ipAddress TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL,
  lastSeenAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drive_items (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  parentId TEXT,
  isFolder INTEGER NOT NULL DEFAULT 0,
  originalName TEXT NOT NULL,
  mimeType TEXT NOT NULL,
  sizeBytes INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  uploadedAt TEXT NOT NULL,
  storagePath TEXT NOT NULL,
  FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_drive_items_user_uploaded
ON drive_items(userId, uploadedAt DESC);

CREATE TABLE IF NOT EXISTS drive_upload_sessions (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  parentId TEXT,
  originalName TEXT NOT NULL,
  mimeType TEXT NOT NULL,
  sizeBytes INTEGER NOT NULL,
  uploadedBytes INTEGER NOT NULL DEFAULT 0,
  tempPath TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  ownerUserId TEXT NOT NULL,
  name TEXT NOT NULL,
  shareToken TEXT NOT NULL UNIQUE,
  joinExpiresAt TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  FOREIGN KEY(ownerUserId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_albums_owner ON albums(ownerUserId);
CREATE INDEX IF NOT EXISTS idx_albums_share_token ON albums(shareToken);

CREATE TABLE IF NOT EXISTS album_contributors (
  id TEXT PRIMARY KEY,
  albumId TEXT NOT NULL,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  ipAddress TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL,
  decidedAt TEXT,
  FOREIGN KEY(albumId) REFERENCES albums(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_album_contributors_token ON album_contributors(token);
CREATE INDEX IF NOT EXISTS idx_album_contributors_album ON album_contributors(albumId, status);

CREATE TABLE IF NOT EXISTS album_items (
  id TEXT PRIMARY KEY,
  albumId TEXT NOT NULL,
  contributorId TEXT,
  uploaderName TEXT NOT NULL DEFAULT '',
  mediaType TEXT NOT NULL,
  originalName TEXT NOT NULL,
  mimeType TEXT NOT NULL,
  sizeBytes INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  takenAt TEXT,
  uploadedAt TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  storagePath TEXT NOT NULL,
  thumbnailPath TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(albumId) REFERENCES albums(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_album_items_album ON album_items(albumId, uploadedAt DESC);
CREATE INDEX IF NOT EXISTS idx_album_items_dedup ON album_items(albumId, checksum);

CREATE TABLE IF NOT EXISTS app_update (
  id TEXT PRIMARY KEY,
  versionCode INTEGER NOT NULL,
  versionName TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  fileName TEXT NOT NULL,
  sizeBytes INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  storagePath TEXT NOT NULL,
  uploadedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS security_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ipAddress TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  userAgent TEXT NOT NULL DEFAULT '',
  deviceId TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  attemptCount INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT NOT NULL,
  lastSeenAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_events_kind_ip
ON security_events(kind, ipAddress, deviceId);

/* ---------- content search ----------
 * Written only by the ML indexer, and only when data/models exists. Every row
 * cascades from the media item or user it describes, so deleting a photo or an
 * account cleans its vectors up the same way it already cleans up files.
 */

-- One CLIP vector per media item: a 512-float32 BLOB, already L2-normalized so
-- a dot product is the cosine. The row doubles as the indexer's "done" marker —
-- absence is what the indexer queries for, so deleting a row re-indexes it.
CREATE TABLE IF NOT EXISTS media_embeddings (
  mediaId TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  embedding BLOB NOT NULL,
  isScreenshot INTEGER NOT NULL DEFAULT 0,
  indexedAt TEXT NOT NULL,
  FOREIGN KEY(mediaId) REFERENCES media_items(id) ON DELETE CASCADE,
  FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_media_embeddings_user ON media_embeddings(userId);

-- A face cluster. An empty name means nobody has answered "who is this?" yet;
-- dismissed means they were asked and skipped, so we stop asking.
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  centroid BLOB NOT NULL,
  faceCount INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_people_user ON people(userId, name);

-- One detected face. The box is "x,y,w,h" in the coordinates of the indexer's
-- working image (see INDEX_IMAGE_SIZE in ml.ts), NOT of the stored original.
-- The crop endpoint re-runs the same resize to make sense of it; changing that
-- size invalidates every box stored here.
CREATE TABLE IF NOT EXISTS faces (
  id TEXT PRIMARY KEY,
  mediaId TEXT NOT NULL,
  userId TEXT NOT NULL,
  personId TEXT,
  box TEXT NOT NULL,
  score REAL NOT NULL,
  embedding BLOB NOT NULL,
  FOREIGN KEY(mediaId) REFERENCES media_items(id) ON DELETE CASCADE,
  FOREIGN KEY(userId) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(personId) REFERENCES people(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_faces_person ON faces(personId);
CREATE INDEX IF NOT EXISTS idx_faces_media ON faces(mediaId);
`);

ensureColumn("album_contributors", "deviceInfo", "TEXT NOT NULL DEFAULT ''");
ensureColumn("users", "storageRoot", "TEXT");
ensureColumn("users", "fileEncryption", "TEXT NOT NULL DEFAULT 'none'");
ensureColumn("users", "fileKeyInput", "TEXT");
ensureColumn("users", "fileGeneration", "TEXT");
db.exec(`CREATE TABLE IF NOT EXISTS file_encryption_migrations (
  userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  job TEXT NOT NULL
)`);
ensureColumn("users", "tokenVersion", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("users", "mustChangePassword", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("drive_items", "parentId", "TEXT");
ensureColumn("drive_items", "isFolder", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("drive_upload_sessions", "parentId", "TEXT");
ensureColumn("device_requests", "deviceName", "TEXT NOT NULL DEFAULT ''");
ensureColumn("device_requests", "platform", "TEXT NOT NULL DEFAULT ''");
ensureColumn("device_requests", "userAgent", "TEXT NOT NULL DEFAULT ''");
ensureColumn("device_requests", "locale", "TEXT NOT NULL DEFAULT ''");
ensureColumn("device_requests", "timeZone", "TEXT NOT NULL DEFAULT ''");
ensureColumn("device_requests", "screenSize", "TEXT NOT NULL DEFAULT ''");
ensureColumn("device_requests", "ipAddress", "TEXT NOT NULL DEFAULT ''");
ensureColumn("media_items", "previewPath", "TEXT NOT NULL DEFAULT ''");
ensureColumn("album_items", "previewPath", "TEXT NOT NULL DEFAULT ''");
db.exec(
  "CREATE INDEX IF NOT EXISTS idx_drive_items_user_parent ON drive_items(userId, parentId, isFolder, originalName)",
);
// Upload dedup: every POST /api/media looks the checksum up before inserting.
db.exec("CREATE INDEX IF NOT EXISTS idx_media_items_user_checksum ON media_items(userId, checksum)");
// Keyset pagination for the gallery listing (newest first).
db.exec(
  "CREATE INDEX IF NOT EXISTS idx_media_items_user_taken ON media_items(userId, COALESCE(takenAt, uploadedAt) DESC, id DESC)",
);
// The same for one album's listing. idx_album_items_album above does not serve
// it: that one is ordered by uploadedAt, the listing by COALESCE(takenAt,
// uploadedAt), so without this SQLite sorted the whole album into a temp
// b-tree on every open.
db.exec(
  "CREATE INDEX IF NOT EXISTS idx_album_items_album_taken ON album_items(albumId, COALESCE(takenAt, uploadedAt) DESC, id DESC)",
);

export function durableTransaction<T>(work: () => T) {
  // File copies are independently flushed before the metadata switch.
  const previous = db.pragma("synchronous", { simple: true });
  db.pragma("synchronous = FULL");
  try {
    return db.transaction(work)();
  } finally {
    db.pragma(`synchronous = ${previous}`);
  }
}

export function run(sql: string, params: SqlValue[] = []) {
  return db.prepare(sql).run(...params);
}

export function all<T>(sql: string, params: SqlValue[] = []): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function one<T>(sql: string, params: SqlValue[] = []): T | null {
  return (db.prepare(sql).get(...params) as T | undefined) || null;
}

function ensureColumn(table: string, column: string, definition: string) {
  const columns = all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function backupBeforeNativeOpen() {
  if (!fs.existsSync(databasePath)) return;
  const markerPath = `${databasePath}.native-ok`;
  if (fs.existsSync(markerPath)) return;

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${databasePath}.bak-${timestamp}`;
  fs.copyFileSync(databasePath, backupPath);
  fs.writeFileSync(markerPath, backupPath);
}
