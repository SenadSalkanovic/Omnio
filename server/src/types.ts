export type Role = "user" | "admin";

export type AuthUser = {
  id: string;
  username: string;
  role: Role;
};

// Buffer covers the BLOB columns: the embedding vectors content search stores.
export type SqlValue = string | number | null | Buffer;

export type DbUser = {
  id: string;
  username: string;
  passwordHash: string;
  mustChangePassword: number;
  quotaBytes: number;
  storageRoot: string | null;
  fileEncryption?: import("./libraryKeys.js").EncryptionMode;
  fileKeyInput?: string | null;
  fileGeneration?: string | null;
  tokenVersion: number;
  createdAt: string;
};

export type DbSecurityEvent = {
  id: string;
  kind: string;
  ipAddress: string;
  path: string;
  userAgent: string;
  deviceId: string;
  detail: string;
  attemptCount: number;
  createdAt: string;
  lastSeenAt: string;
};

export type DbDevice = {
  id: string;
  label: string;
  createdAt: string;
};

export type AlbumRow = {
  id: string;
  ownerUserId: string;
  name: string;
  shareToken: string;
  joinExpiresAt: string;
  createdAt: string;
};

export type AlbumContributorRow = {
  id: string;
  albumId: string;
  name: string;
  token: string;
  status: "pending" | "approved" | "revoked" | "rejected";
  ipAddress: string;
  deviceInfo: string;
  createdAt: string;
  decidedAt: string | null;
};

export type AlbumItemRow = {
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
  uploadedAt: string;
  width: number | null;
  height: number | null;
  storagePath: string;
  thumbnailPath: string;
  previewPath: string;
};

export type DbAppUpdate = {
  id: string;
  versionCode: number;
  versionName: string;
  notes: string;
  fileName: string;
  sizeBytes: number;
  checksum: string;
  storagePath: string;
  uploadedAt: string;
};

export type DbDeviceRequest = {
  id: string;
  label: string;
  deviceName: string;
  platform: string;
  userAgent: string;
  locale: string;
  timeZone: string;
  screenSize: string;
  ipAddress: string;
  createdAt: string;
  lastSeenAt: string;
};

export type MediaRow = {
  id: string;
  userId: string;
  mediaType: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  takenAt: string | null;
  uploadedAt: string;
  width: number | null;
  height: number | null;
  favorite: number;
  storagePath: string;
  thumbnailPath: string;
  previewPath: string;
};

export type DriveRow = {
  id: string;
  userId: string;
  parentId: string | null;
  isFolder: number;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  uploadedAt: string;
  storagePath: string;
};

export type DriveUploadRow = {
  id: string;
  userId: string;
  parentId: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBytes: number;
  tempPath: string;
  createdAt: string;
};

declare global {
  namespace Express {
    interface Request {
      auth?: AuthUser;
      // The row requireUser already had to load to authenticate; set on every
      // request that reaches a user route, so handlers never re-query it.
      user?: DbUser;
      album?: AlbumRow;
      contributor?: AlbumContributorRow;
      // Bytes quotaPrecheck reserved for this request's body, so the upload
      // handler can leave its own reservation out of the exact check.
      uploadReservedBytes?: number;
    }
  }
}
