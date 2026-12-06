import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { encryptFileBytes, payloadBytes } from "./fileCipher.js";

type Bytes = AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array>;

export async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await fsp.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function ensurePayloadDirectory(directory: string) {
  const firstCreated = await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!firstCreated) return;
  const stop = path.dirname(firstCreated);
  for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
    await syncDirectory(parent);
    if (parent === stop) return;
  }
}

export async function writePayload(destination: string, source: Bytes, key?: Buffer) {
  const directory = path.dirname(destination);
  await ensurePayloadDirectory(directory);
  const partial = path.join(directory, `.${randomUUID()}.partial`);
  let size = 0;
  async function* count() {
    for await (const bytes of source) {
      size += bytes.length;
      yield bytes;
    }
  }
  try {
    const bytes = count();
    await pipeline(
      key ? encryptFileBytes(bytes, key) : bytes,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    );
    const handle = await fsp.open(partial, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(partial, destination);
    await syncDirectory(directory);
    return size;
  } finally {
    await fsp.unlink(partial).catch(() => undefined);
  }
}

export async function payloadChecksum(file: string, key?: Buffer) {
  const hash = createHash("sha256");
  for await (const chunk of payloadBytes(file, key)) hash.update(chunk);
  return hash.digest("hex");
}
