import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import { openPayload } from "./fileCipher.js";
import { parseByteRange } from "./storage.js";

export type MediaInput = { file: string; key?: Buffer };

export async function mediaImage({ file, key }: MediaInput) {
  if (!key) return file;
  const source = await openPayload(file, key);
  try {
    // Let FFmpeg handle very large source images without buffering the original.
    if (source.size > 64 * 1024 * 1024) throw new Error("Encrypted image exceeds the memory decode limit.");
    const buffers = [];
    for await (const bytes of source.bytes()) buffers.push(bytes);
    return Buffer.concat(buffers);
  } finally {
    await source.close();
  }
}

export async function withMediaInput<T>(input: MediaInput, work: (address: string, protocols: string) => Promise<T>) {
  if (!input.key) return work(input.file, "file");
  const token = "/" + randomBytes(32).toString("hex");
  const server = createServer(async (req, res) => {
    if (req.url !== token || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404).end();
      return;
    }
    try {
      const file = await openPayload(input.file, input.key);
      try {
        const range = req.headers.range;
        const parsed = range && parseByteRange(range, file.size);
        if (range && !parsed) {
          res.writeHead(416, { "Content-Range": `bytes */${file.size}` }).end();
          return;
        }
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Length", parsed ? parsed.end - parsed.start + 1 : file.size);
        if (parsed) res.writeHead(206, { "Content-Range": `bytes ${parsed.start}-${parsed.end}/${file.size}` });
        if (req.method === "HEAD" || !file.size) res.end();
        else await pipeline(file.bytes(parsed ? parsed.start : undefined, parsed ? parsed.end : undefined), res);
      } finally {
        await file.close();
      }
    } catch {
      res.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Media bridge is unavailable.");
    return await work(`http://127.0.0.1:${address.port}${token}`, "http,tcp");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
