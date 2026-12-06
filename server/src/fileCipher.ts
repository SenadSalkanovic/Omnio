import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";

const magic = Buffer.from("OMNIOFC1");
const chunkBytes = 1024 * 1024;
const tagBytes = 16;
const headerBytes = magic.length + 32;
const footerBytes = 8 + tagBytes;
type Bytes = AsyncIterable<Buffer | Uint8Array>;

function fileKey(key: Buffer, header: Buffer) {
  return Buffer.from(hkdfSync("sha256", key, header.subarray(magic.length), magic, 32));
}

function nonce(index: number) {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(BigInt(index), 4);
  return iv;
}

function seal(key: Buffer, index: number, header: Buffer, bytes: Buffer) {
  const cipher = createCipheriv("aes-256-gcm", key, nonce(index), { authTagLength: tagBytes });
  cipher.setAAD(header);
  return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function unseal(key: Buffer, index: number, header: Buffer, bytes: Buffer) {
  const cipher = createDecipheriv("aes-256-gcm", key, nonce(index), { authTagLength: tagBytes });
  cipher.setAAD(header);
  cipher.setAuthTag(bytes.subarray(-tagBytes));
  return Buffer.concat([cipher.update(bytes.subarray(0, -tagBytes)), cipher.final()]);
}

async function read(handle: FileHandle, size: number, position: number) {
  const result = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(result, offset, size - offset, position + offset);
    if (!bytesRead) throw new Error("Stored file is truncated.");
    offset += bytesRead;
  }
  return result;
}

export async function* encryptFileBytes(source: Bytes, key: Buffer) {
  const header = Buffer.concat([magic, randomBytes(32)]);
  const derived = fileKey(key, header);
  yield header;
  const chunk = Buffer.allocUnsafe(chunkBytes);
  let buffered = 0;
  let index = 1;
  let size = 0;
  for await (const input of source) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    size += bytes.length;
    for (let offset = 0; offset < bytes.length;) {
      const count = bytes.copy(chunk, buffered, offset, offset + chunkBytes - buffered);
      offset += count;
      buffered += count;
      if (buffered === chunkBytes) {
        yield seal(derived, index++, header, chunk);
        buffered = 0;
      }
    }
  }
  if (buffered) yield seal(derived, index, header, chunk.subarray(0, buffered));
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(size));
  yield seal(derived, 0, header, length);
}

export function encryptedFileSize(size: number) {
  return headerBytes + size + Math.ceil(size / chunkBytes) * tagBytes + footerBytes;
}

export async function openPayload(file: string, key?: Buffer) {
  return payloadFromHandle(await fsp.open(file, "r"), key);
}

export async function payloadFromHandle(handle: FileHandle, key?: Buffer) {
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file.");
    const close = () => handle.close();
    if (!key) {
      return {
        size: stat.size,
        bytes: (start = 0, end = stat.size - 1): Bytes =>
          end < start ? (async function* () {})() : handle.createReadStream({ start, end, autoClose: false }),
        close,
      };
    }

    const header = await read(handle, headerBytes, 0);
    if (!header.subarray(0, magic.length).equals(magic) || stat.size < headerBytes + footerBytes)
      throw new Error("Invalid encrypted file.");
    const derived = fileKey(key, header);
    const footer = await read(handle, footerBytes, stat.size - footerBytes);
    const size = Number(unseal(derived, 0, header, footer).readBigUInt64BE());
    if (!Number.isSafeInteger(size) || stat.size !== encryptedFileSize(size))
      throw new Error("Invalid encrypted file length.");

    return {
      size,
      close,
      async *bytes(start = 0, end = size - 1) {
        if (start < 0 || end >= size) throw new Error("Invalid file range.");
        if (end < start) return;
        for (let index = Math.floor(start / chunkBytes); index <= Math.floor(end / chunkBytes); index++) {
          const offset = index * chunkBytes;
          const length = Math.min(chunkBytes, size - offset);
          const encrypted = await read(handle, length + tagBytes, headerBytes + index * (chunkBytes + tagBytes));
          const plain = unseal(derived, index + 1, header, encrypted);
          yield plain.subarray(Math.max(0, start - offset), Math.min(length, end - offset + 1));
        }
      },
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function* payloadBytes(file: string, key?: Buffer) {
  if (!key) {
    yield* createReadStream(file) as Readable & Bytes;
    return;
  }
  const input = await openPayload(file, key);
  try {
    yield* input.bytes();
  } finally {
    await input.close();
  }
}
