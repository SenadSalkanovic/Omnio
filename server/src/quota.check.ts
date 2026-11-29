// Self-check for upload quota reservation: npm run check:quota
// Fails if concurrent uploads can ever both fit into the same free space.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";

// Must be set before config.js is loaded — it decides where the DB lives.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-quota-"));
process.env.DATA_ROOT = tempRoot;

const { run } = await import("./db.js");
const { usageForUser } = await import("./repositories.js");
const { quotaPrecheck, usageBesidesThisUpload } = await import("./security.js");

const GB = 1024 * 1024 * 1024;
// Content-Length is always a whole number of bytes; keep the check honest.
const BIG = Math.floor(4.7 * GB);
const userId = "quota-check-user";
run("INSERT INTO users (id, username, passwordHash, quotaBytes, storageRoot, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  userId,
  "quota-check",
  "x",
  5 * GB,
  "",
  new Date().toISOString(),
]);

// One upload request through the middleware. `end()` is what the response
// 'close' event does in the real server.
function upload(contentLength: number | null) {
  const finishers: Array<() => void> = [];
  let status = 200;
  let passed = false;
  const req = {
    auth: { id: userId },
    header: (name: string) => (name.toLowerCase() === "content-length" && contentLength ? String(contentLength) : ""),
  } as unknown as Request;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
    once(_event: string, listener: () => void) {
      finishers.push(listener);
      return this;
    },
  } as unknown as Response;
  quotaPrecheck(req, res, (() => {
    passed = true;
  }) as NextFunction);
  return {
    req,
    get passed() {
      return passed;
    },
    get status() {
      return status;
    },
    end: () => finishers.forEach((fn) => fn()),
  };
}

const first = upload(BIG);
assert.equal(first.passed, true, "first 4.7GB upload fits in a 5GB quota");

const second = upload(BIG);
assert.equal(second.passed, false, "second concurrent 4.7GB upload must not be admitted");
assert.equal(second.status, 413);

first.end();
assert.equal(usageForUser(userId).usedBytes, 0, "a finished request releases its reservation");
const retry = upload(BIG);
assert.equal(retry.passed, true, "space is available again once the first request ends");
retry.end();

const aborted = upload(BIG);
assert.equal(aborted.passed, true);
aborted.end();
aborted.end();
assert.equal(usageForUser(userId).usedBytes, 0, "double release must not go negative");

assert.equal(upload(null).status, 411, "an upload without Content-Length reserves nothing, so it is refused");

// The exact check the route handlers run after multer must leave the request's
// own reservation out. usageForUser counts live reservations, so adding
// file.size on top of it billed every upload twice and rejected any file
// larger than half the free space — a 61KB photo into an empty 100KB quota 413'd.
const own = upload(BIG);
assert.equal(own.passed, true);
assert.equal(usageForUser(userId).usedBytes, BIG, "the reservation stays live while the handler runs");
assert.equal(
  usageBesidesThisUpload(own.req, userId).usedBytes,
  0,
  "the handler's exact check must not see its own reserved bytes",
);
own.end();

// Chunked drive uploads reserve through their session row, not the map.
run(
  `INSERT INTO drive_upload_sessions (id, userId, parentId, originalName, mimeType, sizeBytes, uploadedBytes, tempPath, createdAt)
   VALUES (?, ?, NULL, ?, ?, ?, 0, ?, ?)`,
  ["session-1", userId, "big.mp4", "video/mp4", BIG, "tmp.part", new Date().toISOString()],
);
assert.equal(usageForUser(userId).usedBytes, BIG, "an open drive session holds its full declared size");
assert.equal(upload(BIG).passed, false, "a direct upload cannot use space an open drive session reserved");

// Only the caller's own reservation is excluded — everyone else's still counts.
const alongside = upload(100 * 1024 * 1024);
assert.equal(alongside.passed, true);
assert.equal(
  usageBesidesThisUpload(alongside.req, userId).usedBytes,
  BIG,
  "space held by other requests stays visible to the handler's exact check",
);
alongside.end();

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log("quota reservation check passed");
