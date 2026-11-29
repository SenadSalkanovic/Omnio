import type { Request } from "express";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import { driveUploadMaxConcurrentFinalizers, driveUploadSessionTtlHours } from "./config.js";
import { all, run } from "./db.js";
import { getUserById } from "./repositories.js";
import { hashFile, storageRootsForUser, safeStorageAbsolute } from "./storage.js";
import type { DbUser, DriveUploadRow } from "./types.js";

const driveUploadHashers = new Map<string, { hash: crypto.Hash; nextOffset: number }>();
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
    forgetDriveUploadState(session.id);
    run("DELETE FROM drive_upload_sessions WHERE id = ? AND userId = ?", [session.id, session.userId]);
  }
}

export async function deleteDriveUploadSession(session: DriveUploadRow, user: DbUser) {
  await fsp.unlink(safeStorageAbsolute(storageRootsForUser(user).uploads, session.tempPath)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  forgetDriveUploadState(session.id);
  run("DELETE FROM drive_upload_sessions WHERE id = ? AND userId = ?", [session.id, user.id]);
}

export async function writeDriveUploadChunk(
  req: Request,
  absolutePath: string,
  session: DriveUploadRow,
  offset: number,
  expectedBytes: number,
) {
  await fsp.open(absolutePath, "a").then((handle) => handle.close());

  const handle = await fsp.open(absolutePath, "r+");
  const existingHash = driveUploadHashers.get(session.id);
  const hashState = existingHash || { hash: crypto.createHash("sha256"), nextOffset: 0 };
  const canHash = hashState.nextOffset === offset;
  if (!canHash) {
    driveUploadHashers.delete(session.id);
  }

  let receivedBytes = 0;
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      if (receivedBytes + buffer.length > expectedBytes) {
        throw new Error("Chunk is larger than declared content length.");
      }
      await handle.write(buffer, 0, buffer.length, offset + receivedBytes);
      if (canHash) {
        hashState.hash.update(buffer);
      }
      receivedBytes += buffer.length;
    }
  } catch (error) {
    if (canHash) {
      driveUploadHashers.delete(session.id);
    }
    throw error;
  } finally {
    await handle.close();
  }

  if (receivedBytes !== expectedBytes) {
    if (canHash) {
      driveUploadHashers.delete(session.id);
    }
    throw new Error("Chunk content length mismatch.");
  }

  if (canHash) {
    hashState.nextOffset += receivedBytes;
    driveUploadHashers.set(session.id, hashState);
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

export async function driveUploadChecksum(session: DriveUploadRow, absolutePath: string) {
  const state = driveUploadHashers.get(session.id);
  if (state?.nextOffset === session.sizeBytes) {
    return state.hash.digest("hex");
  }
  return await hashFile(absolutePath);
}

export function forgetDriveUploadState(uploadId: string) {
  driveUploadHashers.delete(uploadId);
}
