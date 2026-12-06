import fsp from "node:fs/promises";
import path from "node:path";
import { openPayload } from "./fileCipher.js";
import { writePayload } from "./payloadWrites.js";

export async function writeEncryptedDriveChunk(
  source: AsyncIterable<Buffer>,
  directory: string,
  offset: number,
  length: number,
  key: Buffer,
) {
  async function* checkedBytes() {
    let count = 0;
    for await (const bytes of source) {
      count += bytes.length;
      if (count > length) throw new Error("Chunk is larger than declared content length.");
      yield bytes;
    }
    if (count !== length) throw new Error("Chunk content length mismatch.");
  }
  await writePayload(path.join(directory, String(offset)), checkedBytes(), key);
  return length;
}

export async function* encryptedDriveBytes(directory: string, size: number, key: Buffer) {
  for (let offset = 0; offset < size;) {
    const input = await openPayload(path.join(directory, String(offset)), key);
    try {
      if (!input.size || input.size > size - offset) throw new Error("Invalid stored upload chunk.");
      yield* input.bytes();
      offset += input.size;
    } finally {
      await input.close();
    }
  }
}
