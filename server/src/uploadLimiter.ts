import type { Request } from "express";
import fsp from "node:fs/promises";
import { driveUploadMaxConcurrentFinalizers, driveUploadSessionTtlHours } from "./config.js";
import { all, run } from "./db.js";
import { getUserById } from "./repositories.js";
import { storageRootsForUser, safeStorageAbsolute } from "./storage.js";
import type { DbUser, DriveUploadRow } from "./types.js";

let activeDriveUploadFinalizers = 0;
const driveUploadFinalizerQueue: Array<() => void> = [];

export async function cleanupExpiredDriveUploadSessions() {
  const cutoff = new Date(Date.now() - driveUploadSessionTtlHours * 60 * 60 * 1000).toISOString();
  const sessions = all<DriveUploadRow>("SELECT * FROM drive_upload_sessions WHERE createdAt < ?", [cutoff]);
  for (const session of sessions) {
    const user = getUserById(session.userId);
    if (user) {
      await deleteDriveUploadSession(session, user);
      continue;
    }
    run("DELETE FROM drive_upload_sessions WHERE id = ? AND userId = ?", [session.id, session.userId]);
  }
}

export async function removeDriveUploadFiles(session: DriveUploadRow, user: DbUser) {
  const target = safeStorageAbsolute(storageRootsForUser(user).uploads, session.tempPath);
  if (user.fileEncryption && user.fileEncryption !== "none") {
    await fsp.rm(target, { recursive: true, force: true });
  } else {
    await fsp.unlink(target).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function deleteDriveUploadSession(session: DriveUploadRow, user: DbUser) {
  await removeDriveUploadFiles(session, user);
  run("DELETE FROM drive_upload_sessions WHERE id = ? AND userId = ?", [session.id, user.id]);
}

export async function writeDriveUploadChunk(req: Request, absolutePath: string, offset: number, expectedBytes: number) {
  await fsp.open(absolutePath, "a").then((handle) => handle.close());

  const handle = await fsp.open(absolutePath, "r+");
  let receivedBytes = 0;
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      if (receivedBytes + buffer.length > expectedBytes)
        throw new Error("Chunk is larger than declared content length.");
      let written = 0;
      while (written < buffer.length) {
        const { bytesWritten } = await handle.write(
          buffer,
          written,
          buffer.length - written,
          offset + receivedBytes + written,
        );
        if (!bytesWritten) throw new Error("Could not write upload.");
        written += bytesWritten;
      }
      receivedBytes += buffer.length;
    }
    if (receivedBytes !== expectedBytes) throw new Error("Chunk content length mismatch.");
    await handle.truncate(offset + receivedBytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return receivedBytes;
}

export async function withDriveUploadFinalizerSlot<T>(work: () => Promise<T>) {
  if (activeDriveUploadFinalizers >= driveUploadMaxConcurrentFinalizers) {
    await new Promise<void>((resolve) => driveUploadFinalizerQueue.push(resolve));
  }
  activeDriveUploadFinalizers += 1;
  try {
    return await work();
  } finally {
    activeDriveUploadFinalizers -= 1;
    driveUploadFinalizerQueue.shift()?.();
  }
}
