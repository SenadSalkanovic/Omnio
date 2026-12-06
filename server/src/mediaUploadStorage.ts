import { randomBytes, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { StorageEngine } from "multer";
import { uploadTmpRoot } from "./config.js";
import { writePayload } from "./payloadWrites.js";

const key = randomBytes(32);
const incoming = path.join(uploadTmpRoot, "encrypted-incoming");

export async function initializeMediaUploadStorage() {
  // Files left by a crash are ephemeral and their process key is gone.
  await fsp.rm(incoming, { recursive: true, force: true });
}

export function mediaUploadKey(file: Express.Multer.File) {
  return file.destination === incoming ? key : undefined;
}

export const mediaUploadStorage: StorageEngine = {
  _handleFile(req, file, callback) {
    const filename = randomUUID();
    const destination = path.join(incoming, filename);
    const abort = () => file.stream.destroy(new Error("Upload disconnected."));
    req.once("aborted", abort);
    void writePayload(destination, file.stream, key)
      .then(async (size) => {
        if (req.aborted) {
          await fsp.unlink(destination);
          throw new Error("Upload disconnected.");
        }
        callback(null, { destination: incoming, filename, path: destination, size });
      })
      .catch(async (error) => {
        await fsp.unlink(destination).catch(() => undefined);
        callback(error);
      })
      .finally(() => req.off("aborted", abort));
  },
  _removeFile(_req, file, callback) {
    fsp.unlink(file.path).then(() => callback(null), callback);
  },
};
