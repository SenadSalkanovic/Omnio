import { assertLibraryWritable } from "./libraryMigration.js";
import { libraryKey } from "./libraryKeys.js";
import type { RequestHandler } from "express";
import fsp from "node:fs/promises";
import { getUserById } from "./repositories.js";

let activeWrites = 0;
let migrating = false;
const migrationWaiters: Array<() => void> = [];

export class StorageBusyError extends Error {}

export function beginStorageWrite() {
  if (migrating) throw new StorageBusyError("Storage migration is in progress. Try again later.");
  activeWrites++;
  return () => {
    activeWrites--;
  };
}

export function beginStorageMigration() {
  if (migrating || activeWrites) throw new StorageBusyError("Storage is busy. Retry when uploads and previews finish.");
  migrating = true;
  return () => {
    migrating = false;
    for (const resolve of migrationWaiters.splice(0)) resolve();
  };
}

export async function waitForStorageWrite() {
  while (migrating) await new Promise<void>((resolve) => migrationWaiters.push(resolve));
  return beginStorageWrite();
}

// Hold through the handler's finally block, even if the client disconnects.
export function storageWrite(handler: RequestHandler, acquire = beginStorageWrite): RequestHandler {
  return async (req, res, next) => {
    let release: (() => void) | undefined;
    try {
      release = acquire();
      if (req.user) {
        const user = getUserById(req.user.id);
        if (!user) {
          if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
          return res.status(404).json({ error: "User not found." });
        }
        req.user = user;
      }
      const owner = req.user || (req.album && getUserById(req.album.ownerUserId));
      if (owner) {
        assertLibraryWritable(owner.id);
        libraryKey(owner);
      }
      return await handler(req, res, next);
    } catch (error) {
      if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
      if (error instanceof StorageBusyError) {
        return res.status(409).json({ error: error.message });
      }
      return next(error);
    } finally {
      release?.();
    }
  };
}
