// This module is also bundled into the isolated reader and janitor. No app config or DB imports.
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, scrypt } from "node:crypto";
import { promisify } from "node:util";

export const shareLifetimeMs = 24 * 60 * 60 * 1000;
export const shareIdPattern = /^[a-f0-9]{64}$/;
export const shareFilePattern = /^[a-f0-9-]{36}$/;
const scryptAsync = promisify(scrypt);
export async function shareFileKey(password: string, id: string) {
  return (await scryptAsync(password, Buffer.from(id, "hex"), 32)) as Buffer;
}

export type ShareManifest = {
  version: 1;
  id: string;
  expiresAt: number;
  passwordHash: string;
  encrypted?: true;
  items: Array<{ id: string; name: string; size: number; checksum: string }>;
};

export function shareIdForToken(token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid share token.");
  return createHash("sha256").update(token).digest("hex");
}

export async function checkedDirectory(directory: string) {
  const absolute = path.resolve(directory);
  if ((await fsp.realpath(absolute)) !== absolute || !(await fsp.lstat(absolute)).isDirectory()) {
    throw new Error("Unsafe share directory.");
  }
  return absolute;
}

export async function openRegularFile(root: string, relative: string) {
  const base = await checkedDirectory(root);
  if (!relative || path.isAbsolute(relative) || relative.includes("\\") || relative.includes("\0"))
    throw new Error("Invalid file path.");
  const absolute = path.resolve(base, relative);
  if (
    !absolute.startsWith(base + path.sep) ||
    (await fsp.realpath(path.dirname(absolute))) !== path.dirname(absolute)
  ) {
    throw new Error("Invalid file path.");
  }
  // NONBLOCK also prevents a malicious FIFO from hanging open() before fstat().
  const handle = await fsp.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Only independent regular files can be shared.");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readShareManifest(root: string, id: string): Promise<ShareManifest> {
  if (!shareIdPattern.test(id)) throw new Error("Invalid share.");
  const file = await openRegularFile(root, `published/${id}/manifest.json`);
  try {
    if ((await file.stat()).size > 512 * 1024) throw new Error("Invalid manifest.");
    const value = JSON.parse(await file.readFile("utf8")) as ShareManifest;
    if (
      value.version !== 1 ||
      (value.encrypted !== undefined && value.encrypted !== true) ||
      value.id !== id ||
      !Number.isSafeInteger(value.expiresAt) ||
      !/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/.test(value.passwordHash) ||
      !Array.isArray(value.items) ||
      !value.items.length ||
      value.items.length > 500
    )
      throw new Error("Invalid manifest.");
    const ids = new Set<string>();
    for (const item of value.items) {
      if (
        !shareFilePattern.test(item.id) ||
        ids.has(item.id) ||
        typeof item.name !== "string" ||
        !item.name ||
        item.name.length > 240 ||
        /[\u0000-\u001f\u007f]/.test(item.name) ||
        !Number.isSafeInteger(item.size) ||
        item.size < 0 ||
        !shareIdPattern.test(item.checksum)
      )
        throw new Error("Invalid manifest.");
      ids.add(item.id);
    }
    return value;
  } finally {
    await file.close();
  }
}

export async function retireShare(root: string, id: string) {
  if (!shareIdPattern.test(id)) throw new Error("Invalid share.");
  await checkedDirectory(root);
  await checkedDirectory(path.join(root, "published"));
  await checkedDirectory(path.join(root, "retired"));
  try {
    await fsp.rename(path.join(root, "published", id), path.join(root, "retired", id));
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function removeShareCopies(root: string, id: string) {
  await retireShare(root, id);
  for (const area of ["retired", "staging"]) {
    await checkedDirectory(path.join(root, area));
    await fsp.rm(path.join(root, area, id), { recursive: true, force: true });
  }
}

export async function cleanupShareFiles(root: string, now = Date.now()) {
  await checkedDirectory(root);
  for (const id of await fsp.readdir(path.join(root, "published"))) {
    if (!shareIdPattern.test(id)) continue;
    const manifest = await readShareManifest(root, id).catch(() => null);
    if (!manifest || manifest.expiresAt <= now) {
      try {
        await removeShareCopies(root, id);
      } catch {
        console.error("Temporary share cleanup failed; will retry.");
      }
    }
  }
  for (const id of await fsp.readdir(path.join(root, "retired"))) {
    if (!shareIdPattern.test(id)) continue;
    try {
      await removeShareCopies(root, id);
    } catch {
      console.error("Temporary share cleanup failed; will retry.");
    }
  }
}
