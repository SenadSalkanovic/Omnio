import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import express from "express";
import bcrypt from "bcryptjs";

if (process.platform !== "linux") {
  console.log("Temporary share isolation checks require Linux; skipped.");
  process.exit(0);
}

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "gallery-temporary-shares-"));
process.env.DATA_ROOT = path.join(temp, "data");
process.env.TEMPORARY_SHARE_ROOT = path.join(temp, "shares");
process.env.JWT_SECRET = "temporary-share-test-only-secret-with-enough-entropy";
await fs.mkdir(process.env.TEMPORARY_SHARE_ROOT);
const { run, one, db } = await import("./db.js");
const { createTemporaryShareRouter, initializeTemporaryShares, sweepTemporaryShares, revokeUserTemporaryShares } =
  await import("./temporaryShares.js");
const { requireAllowedDevice, requireUser, signUserToken, setMediaCookie } = await import("./auth.js");
const { usageForUser, getUserById } = await import("./repositories.js");
const { storageRootsForUser } = await import("./storage.js");
const { createTemporaryShareServer } = await import("./temporarySharePublic.js");
const { shareIdForToken, openRegularFile, readShareManifest, cleanupShareFiles, shareLifetimeMs } =
  await import("./temporaryShareFiles.js");
const root = process.env.TEMPORARY_SHARE_ROOT;
const password = "test-password-12345";
const owner = crypto.randomUUID(),
  other = crypto.randomUUID(),
  device = crypto.randomUUID();
for (const id of [owner, other])
  run("INSERT INTO users (id, username, passwordHash, quotaBytes, createdAt) VALUES (?, ?, 'x', ?, ?)", [
    id,
    id,
    1_000_000_000,
    new Date().toISOString(),
  ]);
run("INSERT INTO allowed_devices (id, label, createdAt) VALUES (?, 'test', ?)", [device, new Date().toISOString()]);
const ownerUser = getUserById(owner)!;
const roots = storageRootsForUser(ownerUser);
await fs.mkdir(path.join(roots.originals, owner), { recursive: true });
await fs.mkdir(path.join(roots.drive, owner), { recursive: true });
const original = Buffer.from("private synthetic photo contents");
const checksum = crypto.createHash("sha256").update(original).digest("hex");
const media = crypto.randomUUID(),
  drive = crypto.randomUUID();
await fs.writeFile(path.join(roots.originals, owner, `${media}.jpg`), original);
await fs.writeFile(path.join(roots.drive, owner, `${drive}.bin`), original);
run(
  "INSERT INTO media_items (id, userId, mediaType, originalName, mimeType, sizeBytes, checksum, uploadedAt, storagePath, thumbnailPath) VALUES (?, ?, 'photo', ?, 'image/jpeg', ?, ?, ?, ?, '')",
  [
    media,
    owner,
    "<img src=x onerror=alert(1)>.jpg\r\n",
    original.length,
    checksum,
    new Date().toISOString(),
    `${owner}/${media}.jpg`,
  ],
);
run(
  "INSERT INTO drive_items (id, userId, originalName, mimeType, sizeBytes, checksum, uploadedAt, storagePath) VALUES (?, ?, 'file.txt', 'text/plain', ?, ?, ?, ?)",
  [drive, owner, original.length, checksum, new Date().toISOString(), `${owner}/${drive}.bin`],
);
await initializeTemporaryShares();
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use("/api", requireAllowedDevice, requireUser);
app.use("/api/temporary-shares", createTemporaryShareRouter());
const apiServer = app.listen(0, "127.0.0.1");
await once(apiServer, "listening");
const apiOrigin = `http://127.0.0.1:${(apiServer.address() as import("node:net").AddressInfo).port}`;
const servers: http.Server[] = [apiServer];
const auth = (user = owner) => ({
  "Content-Type": "application/json",
  "X-Device-Id": device,
  Authorization: `Bearer ${signUserToken(getUserById(user)!)}`,
});
async function api(url: string, method = "GET", body?: unknown, user = owner) {
  return fetch(`${apiOrigin}/api/temporary-shares${url}`, {
    method,
    headers: auth(user),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function create(items: unknown = [{ kind: "media", id: media }], pass = password) {
  const response = await api("", "POST", { items, password: pass });
  const body = await response.json();
  return { response, share: body.share, body };
}
async function waitForShare(id: string, user = owner) {
  for (let i = 0; i < 200; i++) {
    const row = (await (await api(`/${id}`, "GET", undefined, user)).json()).share;
    if (row.state !== "preparing") return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Share preparation did not finish.");
}
async function publicServer() {
  const reservation = http.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as import("node:net").AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const address = `http://127.0.0.1:${port}`;
  const reader = await createTemporaryShareServer({
    root,
    origin: address,
    webRoot: path.resolve("temporary-share/public"),
  });
  reader.listen(port, "127.0.0.1");
  await once(reader, "listening");
  servers.push(reader);
  const request = (url: string, init: RequestInit = {}) =>
    fetch(address + url, { ...init, headers: { ...init.headers } });
  async function unlock(token: string, pass = password) {
    const response = await request("/unlock", {
      method: "POST",
      headers: { Origin: address, "Content-Type": "application/json" },
      body: JSON.stringify({ token, password: pass }),
    });
    return { response, cookie: response.headers.get("set-cookie")?.split(";")[0] || "", body: await response.json() };
  }
  return { reader, address, request, unlock };
}
async function fixture(expiresAt: number, size = original.length) {
  const token = crypto.randomBytes(32).toString("base64url");
  const id = shareIdForToken(token),
    fileId = crypto.randomUUID();
  const directory = path.join(root, "published", id);
  await fs.mkdir(directory);
  const file = await fs.open(path.join(directory, `${fileId}.bin`), "wx");
  await file.truncate(size);
  await file.close();
  const manifest = {
    version: 1,
    id,
    expiresAt,
    passwordHash: await bcrypt.hash(password, 12),
    items: [{ id: fileId, name: "safe-file.bin", size, checksum }],
  };
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest));
  return { token, id, fileId, directory, manifest };
}

try {
  assert.equal(
    (await fetch(apiOrigin + "/api/temporary-shares")).status,
    403,
    "owner routes require an approved device",
  );
  assert.equal(
    (await fetch(apiOrigin + "/api/temporary-shares", { headers: { "X-Device-Id": device } })).status,
    401,
    "owner routes require a login",
  );
  assert.equal((await create([], password)).response.status, 400);
  assert.equal((await create(undefined, "short")).response.status, 400);
  assert.equal(
    (await create(undefined, "😀".repeat(19))).response.status,
    400,
    "bcrypt byte limit is validated before hashing",
  );
  assert.equal(
    (
      await create([
        { kind: "media", id: media },
        { kind: "media", id: media },
      ])
    ).response.status,
    400,
  );
  assert.equal((await create(Array.from({ length: 501 }, () => ({ kind: "media", id: media })))).response.status, 400);
  assert.equal((await create([{ kind: "media", id: "../outside" }])).response.status, 404);
  assert.equal((await api("", "POST", { items: [{ kind: "media", id: media }], password }, other)).status, 404);
  const baseUsage = usageForUser(owner).usedBytes;
  run("UPDATE users SET quotaBytes = ? WHERE id = ?", [baseUsage, owner]);
  assert.equal((await create()).response.status, 413);
  run("UPDATE users SET quotaBytes = 1000000000 WHERE id = ?", [owner]);

  // Global preparation admission is shared by all owners, not one limiter per account.
  async function anotherOwner() {
    const user = crypto.randomUUID(),
      fileId = crypto.randomUUID();
    run("INSERT INTO users (id, username, passwordHash, quotaBytes, createdAt) VALUES (?, ?, 'x', 1000000, ?)", [
      user,
      user,
      new Date().toISOString(),
    ]);
    await fs.mkdir(path.join(roots.originals, user));
    await fs.writeFile(path.join(roots.originals, user, "photo.jpg"), original);
    run(
      "INSERT INTO media_items (id, userId, mediaType, originalName, mimeType, sizeBytes, checksum, uploadedAt, storagePath, thumbnailPath) VALUES (?, ?, 'photo', 'photo.jpg', 'image/jpeg', ?, ?, ?, ?, '')",
      [fileId, user, original.length, checksum, new Date().toISOString(), `${user}/photo.jpg`],
    );
    return { user, fileId };
  }
  const concurrentOwner = await anotherOwner(),
    deletedOwner = await anotherOwner();
  const a = await create();
  const b = await api(
    "",
    "POST",
    { items: [{ kind: "media", id: concurrentOwner.fileId }], password },
    concurrentOwner.user,
  );
  assert.equal(b.status, 202);
  const bShare = (await b.json()).share;
  assert.equal(
    (await api("", "POST", { items: [{ kind: "media", id: deletedOwner.fileId }], password }, deletedOwner.user))
      .status,
    429,
    "only two preparations globally",
  );
  assert.equal((await waitForShare(a.share.id)).state, "ready");
  assert.equal((await waitForShare(bShare.id, concurrentOwner.user)).state, "ready");
  await api(`/${a.share.id}`, "DELETE");
  await api(`/${bShare.id}`, "DELETE", undefined, concurrentOwner.user);
  const deletion = await api(
    "",
    "POST",
    { items: [{ kind: "media", id: deletedOwner.fileId }], password },
    deletedOwner.user,
  );
  const deletionShare = (await deletion.json()).share;
  assert.equal(deletion.status, 202);
  run("DELETE FROM users WHERE id = ?", [deletedOwner.user]);
  await new Promise((resolve) => setTimeout(resolve, 900));
  await assert.rejects(
    readShareManifest(root, deletionShare.id),
    "deleting the owner while preparing never publishes a share",
  );
  await assert.rejects(fs.access(path.join(root, "staging", deletionShare.id)));

  const made = await create([
    { kind: "media", id: media },
    { kind: "drive", id: drive },
  ]);
  assert.equal(made.response.status, 202);
  assert.equal(made.share.url, null, "a preparing share never exposes its token");
  assert.equal(
    usageForUser(owner).usedBytes,
    baseUsage + original.length * 2,
    "preparing copies reserve quota immediately",
  );
  assert.equal((await create()).response.status, 429, "one preparation per user");
  const ready = await waitForShare(made.share.id);
  assert.equal(ready.state, "ready", JSON.stringify(ready));
  assert.ok(ready.expiresAt <= Date.now() + shareLifetimeMs && ready.expiresAt > Date.now() + shareLifetimeMs - 5000);
  assert.equal((await api(`/${ready.id}`, "GET", undefined, other)).status, 404);
  assert.equal((await api(`/${ready.id}`, "DELETE", undefined, other)).status, 404);
  const manifest = await readShareManifest(root, ready.id);
  assert.equal(manifest.items.length, 2);
  assert.ok(!JSON.stringify(manifest).includes(owner) && !JSON.stringify(manifest).includes(password));
  assert.ok(!/[\r\n]/.test(manifest.items[0].name));
  assert.deepEqual(await fs.readFile(path.join(root, "published", ready.id, `${manifest.items[0].id}.bin`)), original);
  assert.notEqual(
    (await fs.stat(path.join(root, "published", ready.id, `${manifest.items[0].id}.bin`))).ino,
    (await fs.stat(path.join(roots.originals, owner, `${media}.jpg`))).ino,
  );

  const reader = await publicServer();
  const token = new URL(ready.url).hash.slice(1);
  assert.equal(
    (await reader.request("/", { headers: { "Sec-Fetch-Site": "cross-site" } })).status,
    200,
    "links from email/websites can open the landing page",
  );
  assert.equal((await reader.request(`/shares/${ready.id}`)).status, 401);
  assert.equal((await reader.request(`/shares/${ready.id}/files/${manifest.items[0].id}/preview`)).status, 401);
  assert.equal((await reader.unlock(token, "wrong-password")).response.status, 403);
  const unlocked = await reader.unlock(token);
  assert.equal(unlocked.response.status, 200);
  const setCookie = unlocked.response.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.ok(!setCookie.includes("Domain="));
  const headers = { Cookie: unlocked.cookie };
  const list = await reader.request(`/shares/${ready.id}`, { headers });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).items[0].name, manifest.items[0].name);
  const url = `/shares/${ready.id}/files/${manifest.items[0].id}`;
  const full = await reader.request(url, { headers });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("cache-control"), "no-store");
  assert.equal(full.headers.get("content-type"), "application/octet-stream");
  assert.match(full.headers.get("content-disposition")!, /^attachment;/);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), original);
  assert.equal((await reader.request(url + "/preview", { headers })).status, 415, "a filename alone cannot enable PDF rendering");
  const pdfBytes = Buffer.from("%PDF-1.4\nsynthetic PDF for response policy checks");
  const pdfFixture = await fixture(Date.now() + 60_000, pdfBytes.length);
  pdfFixture.manifest.items[0].name = "preview.pdf";
  pdfFixture.manifest.items[0].checksum = crypto.createHash("sha256").update(pdfBytes).digest("hex");
  await fs.writeFile(path.join(pdfFixture.directory, `${pdfFixture.fileId}.bin`), pdfBytes);
  await fs.writeFile(path.join(pdfFixture.directory, "manifest.json"), JSON.stringify(pdfFixture.manifest));
  const pdfUrl = `/shares/${pdfFixture.id}/files/${pdfFixture.fileId}/preview`;
  assert.equal((await reader.request(pdfUrl, { headers })).status, 401, "PDF preview remains scoped to its own share");
  const pdfGrant = await reader.unlock(pdfFixture.token);
  const pdfHeaders = { Cookie: pdfGrant.cookie };
  const pdfPreview = await reader.request(pdfUrl, { headers: pdfHeaders });
  assert.equal(pdfPreview.status, 200);
  assert.equal(pdfPreview.headers.get("content-type"), "application/pdf");
  assert.match(pdfPreview.headers.get("content-disposition")!, /^inline;/);
  assert.equal(pdfPreview.headers.get("cache-control"), "no-store");
  assert.equal(pdfPreview.headers.get("x-content-type-options"), "nosniff");
  assert.match(pdfPreview.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.deepEqual(Buffer.from(await pdfPreview.arrayBuffer()), pdfBytes);
  const pdfRange = await reader.request(pdfUrl, { headers: { ...pdfHeaders, Range: "bytes=0-4" } });
  assert.equal(pdfRange.status, 206);
  assert.equal(await pdfRange.text(), "%PDF-");
  assert.equal((await reader.request(pdfUrl, { method: "HEAD", headers: pdfHeaders })).status, 200);
  await fs.writeFile(path.join(pdfFixture.directory, `${pdfFixture.fileId}.bin`), Buffer.alloc(pdfBytes.length, 32));
  assert.equal((await reader.request(pdfUrl, { headers: pdfHeaders })).status, 415, "a spoofed PDF cannot become an inline HTML document");
  await fs.rm(pdfFixture.directory, { recursive: true });
  assert.equal((await reader.request(pdfUrl, { headers: pdfHeaders })).status, 410, "revoked PDF previews reject their old session");
  const ranged = await reader.request(url, { headers: { ...headers, Range: "bytes=2-6" } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), original.subarray(2, 7));
  assert.equal((await reader.request(url, { method: "HEAD", headers })).status, 200);
  assert.equal((await reader.request(url, { headers: { ...headers, Range: "bytes=0-1,3-4" } })).status, 416);
  assert.equal((await reader.request(url, { headers: { ...headers, Range: "bytes=999999-" } })).status, 416);
  assert.equal((await reader.request(`/shares/${ready.id}/files/%2e%2e%2fmanifest.json`, { headers })).status, 404);
  assert.equal(
    (
      await reader.request("/unlock", {
        method: "POST",
        headers: { Origin: "https://gallery.example.com", "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await reader.request(url, { headers: { ...headers, Origin: "https://gallery.example.com" } })).headers.get(
      "access-control-allow-origin",
    ),
    null,
  );

  await fs.symlink(path.join(roots.originals, owner, `${media}.jpg`), path.join(root, "symlink"));
  await assert.rejects(openRegularFile(root, "symlink"));
  await fs.link(path.join(roots.originals, owner, `${media}.jpg`), path.join(root, "hardlink"));
  await assert.rejects(openRegularFile(root, "hardlink"));
  await fs.unlink(path.join(root, "hardlink"));
  await fs.symlink(roots.originals, path.join(root, "outside"));
  await assert.rejects(openRegularFile(root, `outside/${owner}/${media}.jpg`));
  await assert.rejects(openRegularFile(root, "../data/gallery.sqlite"));

  // The maximum selection with long Unicode filenames must fit the manifest bound.
  const unicodeShare = await fixture(Date.now() + 60_000);
  unicodeShare.manifest.items = Array.from({ length: 500 }, () => ({
    id: crypto.randomUUID(),
    name: "界".repeat(240),
    size: 1,
    checksum,
  }));
  await fs.writeFile(path.join(unicodeShare.directory, "manifest.json"), JSON.stringify(unicodeShare.manifest));
  assert.equal((await readShareManifest(root, unicodeShare.id)).items.length, 500);
  await fs.rm(unicodeShare.directory, { recursive: true });

  const second = await create();
  const secondReady = await waitForShare(second.share.id);
  assert.equal(secondReady.state, "ready");
  assert.equal(
    (await reader.request(`/shares/${secondReady.id}`, { headers })).status,
    401,
    "a session cannot authorize another share",
  );
  assert.equal((await api(`/${ready.id}`, "DELETE")).status, 200);
  assert.equal((await reader.request(url, { headers })).status, 410);
  await assert.rejects(fs.access(path.join(root, "published", ready.id)));
  assert.deepEqual(
    await fs.readFile(path.join(roots.originals, owner, `${media}.jpg`)),
    original,
    "revocation never removes originals",
  );

  // Failed cleanup is unavailable publicly, remains charged, and is retried.
  const blocked = path.join(root, "published", secondReady.id, "blocked");
  await fs.mkdir(blocked);
  await fs.writeFile(path.join(blocked, "blocked.bin"), "cleanup retry test");
  await fs.chmod(blocked, 0o500);
  const originalError = console.error;
  const cleanupErrors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    cleanupErrors.push(args);
  };
  try {
    assert.equal((await api(`/${secondReady.id}`, "DELETE")).status, 500);
  } finally {
    console.error = originalError;
  }
  assert.ok(cleanupErrors.length, "cleanup failures are recorded for retry");
  await assert.rejects(readShareManifest(root, secondReady.id));
  assert.ok(usageForUser(owner).usedBytes > baseUsage);
  await fs.chmod(path.join(root, "retired", secondReady.id, "blocked"), 0o700);
  await sweepTemporaryShares();
  assert.equal(usageForUser(owner).usedBytes, baseUsage);

  // Simulate an interrupted preparation, including an already-published orphan.
  const interrupted = crypto.randomBytes(32).toString("base64url"),
    interruptedId = shareIdForToken(interrupted);
  run(
    "INSERT INTO temporary_shares (id, ownerUserId, token, state, sizeBytes, createdAt) VALUES (?, ?, ?, 'preparing', 123, ?)",
    [interruptedId, owner, interrupted, Date.now()],
  );
  await fs.mkdir(path.join(root, "staging", interruptedId));
  await initializeTemporaryShares();
  assert.equal(
    one<{ state: string }>("SELECT state FROM temporary_shares WHERE id = ?", [interruptedId])?.state,
    "failed",
  );
  await assert.rejects(fs.access(path.join(root, "staging", interruptedId)));
  assert.equal(usageForUser(owner).usedBytes, baseUsage);

  // A disk-space failure is a failed preparation, never a partially public share.
  const realStatfs = fs.statfs;
  Object.defineProperty(fs, "statfs", { value: async () => ({ bavail: 0n, bsize: 4096n }), configurable: true });
  try {
    const noDisk = await create();
    assert.equal((await waitForShare(noDisk.share.id)).state, "failed");
    await assert.rejects(readShareManifest(root, noDisk.share.id));
    assert.equal(usageForUser(owner).usedBytes, baseUsage);
  } finally {
    Object.defineProperty(fs, "statfs", { value: realStatfs, configurable: true });
  }

  // A database failure at publication must remove staged copies and reservation.
  db.exec(
    "CREATE TEMP TRIGGER fail_share_publication BEFORE UPDATE OF state ON temporary_shares WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'synthetic commit failure'); END",
  );
  try {
    const commitFailure = await create();
    assert.equal((await waitForShare(commitFailure.share.id)).state, "failed");
    await assert.rejects(readShareManifest(root, commitFailure.share.id));
    assert.equal(usageForUser(owner).usedBytes, baseUsage);
  } finally {
    db.exec("DROP TRIGGER fail_share_publication");
  }

  // Corrupt sources must fail with no publication or leaked quota.
  run("UPDATE media_items SET checksum = ? WHERE id = ?", ["0".repeat(64), media]);
  const corrupt = await create();
  assert.equal((await waitForShare(corrupt.share.id)).state, "failed");
  assert.equal(usageForUser(owner).usedBytes, baseUsage);
  run("UPDATE media_items SET checksum = ? WHERE id = ?", [checksum, media]);
  const cancelled = await create();
  assert.equal((await api(`/${cancelled.share.id}`, "DELETE")).status, 200);
  assert.equal((await waitForShare(cancelled.share.id)).state, "revoked");
  for (let i = 0; i < 100 && usageForUser(owner).usedBytes !== baseUsage; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(usageForUser(owner).usedBytes, baseUsage);
  const owned = await create();
  assert.equal((await waitForShare(owned.share.id)).state, "ready");
  await revokeUserTemporaryShares(owner);
  await assert.rejects(readShareManifest(root, owned.share.id));

  // Expiry is enforced without waiting for the janitor; sessions do not survive restart.
  const expiring = await fixture(Date.now() + 1600);
  const shortReader = await publicServer();
  const short = await shortReader.unlock(expiring.token);
  assert.equal(short.response.status, 200);
  const shortUrl = `/shares/${expiring.id}/files/${expiring.fileId}`;
  const restarted = await publicServer();
  assert.equal((await restarted.request(shortUrl, { headers: { Cookie: short.cookie } })).status, 401);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiring.manifest.expiresAt - Date.now() + 20)));
  assert.equal((await shortReader.request(shortUrl, { headers: { Cookie: short.cookie } })).status, 401);
  await cleanupShareFiles(root);
  await assert.rejects(fs.access(expiring.directory));

  // Keep sockets under backpressure, so revocation must close real open descriptors.
  async function hold(reader: Awaited<ReturnType<typeof publicServer>>, url: string, cookie: string) {
    let closedAt = 0;
    const request = http.get(reader.address + url, { headers: { Cookie: cookie } });
    request.on("error", () => undefined);
    const [response] = (await once(request, "response")) as [http.IncomingMessage];
    assert.equal(response.statusCode, 200);
    response.pause();
    const closed = new Promise<number>((resolve) => {
      response.on("aborted", () => {
        closedAt = Date.now();
        resolve(closedAt);
      });
      response.on("error", () => undefined);
      response.on("end", () => resolve(Date.now()));
    });
    return { request, response, closed };
  }
  const large = await fixture(Date.now() + 60_000, 128 * 1024 * 1024);
  const streams = await publicServer();
  const held: Array<Awaited<ReturnType<typeof hold>>> = [];
  try {
    const firstGrant = await streams.unlock(large.token);
    const largeUrl = `/shares/${large.id}/files/${large.fileId}`;
    for (let i = 0; i < 4; i++) held.push(await hold(streams, largeUrl, firstGrant.cookie));
    assert.equal(
      (await streams.request(largeUrl, { method: "HEAD", headers: { Cookie: firstGrant.cookie, Range: "bytes=0-1" } }))
        .status,
      429,
      "HEAD/Range cannot bypass the four-download session limit",
    );
    for (let group = 0; group < 3; group++) {
      const grant = await streams.unlock(large.token);
      for (let i = 0; i < 4; i++) held.push(await hold(streams, largeUrl, grant.cookie));
    }
    const extra = await streams.unlock(large.token);
    assert.equal(
      (await streams.request(largeUrl, { method: "HEAD", headers: { Cookie: extra.cookie } })).status,
      429,
      "global limit is sixteen even across distinct sessions",
    );
    const revokedAt = Date.now();
    await fs.rename(large.directory, path.join(root, "retired", large.id));
    await new Promise((resolve) => setTimeout(resolve, 350));
    for (const stream of held) stream.response.resume();
    const deadlines = await Promise.race([
      Promise.all(held.map((stream) => stream.closed)),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Revocation did not stop downloads")), 1500),
      ),
    ]);
    assert.ok(
      deadlines.every((time) => time - revokedAt < 1000),
      "revoked open transfers stop within one second",
    );
  } finally {
    for (const stream of held) stream.request.destroy();
  }
  await cleanupShareFiles(root);
  const transferExpiry = await fixture(Date.now() + 2200, 128 * 1024 * 1024);
  const expiryReader = await publicServer();
  const expiryGrant = await expiryReader.unlock(transferExpiry.token);
  const transfer = await hold(
    expiryReader,
    `/shares/${transferExpiry.id}/files/${transferExpiry.fileId}`,
    expiryGrant.cookie,
  );
  try {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, transferExpiry.manifest.expiresAt - Date.now() + 100)),
    );
    transfer.response.resume();
    const ended = await Promise.race([
      transfer.closed,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Expiry did not stop download")), 1000),
      ),
    ]);
    assert.ok(
      ended - transferExpiry.manifest.expiresAt < 1000,
      "expiry stops already-open downloads without janitor help",
    );
  } finally {
    transfer.request.destroy();
  }
  await cleanupShareFiles(root);

  // Limiters also apply to HEAD/Range and cannot be bypassed by a spoofed IP header.
  const limited = await publicServer();
  for (let i = 0; i < 10; i++) assert.equal((await limited.unlock("A".repeat(43), "wrong")).response.status, 403);
  assert.equal((await limited.unlock(token, password)).response.status, 429);
  assert.equal(
    (
      await limited.request("/unlock", {
        method: "POST",
        headers: {
          Origin: limited.address,
          "Content-Type": "application/json",
          "X-Share-Client-IP": "1.2.3.4",
          "X-Forwarded-For": "1.2.3.4",
        },
        body: JSON.stringify({ token, password }),
      })
    ).status,
    429,
  );

  let mediaCookie = "";
  setMediaCookie(
    {
      cookie: (_name: string, _value: string, options: object) => {
        mediaCookie = JSON.stringify(options);
      },
    } as never,
    ownerUser,
    device,
  );
  assert.ok(!mediaCookie.includes("domain"), "Gallery's media cookie remains host-only");
  assert.ok(!JSON.stringify(await (await api("")).json()).includes(password));
  console.log(
    "Temporary shares: ownership, independent copies, quotas, checksums, sessions, traversal, revocation, cleanup, expiry and request limits passed.",
  );
} finally {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  db.close();
  await fs.chmod(path.join(root, "retired"), 0o700).catch(() => undefined);
  async function restore(directory: string) {
    await fs.chmod(directory, 0o700);
    for (const entry of await fs.readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) await restore(path.join(directory, entry.name));
  }
  await restore(temp);
  await fs.rm(temp, { recursive: true, force: true });
}
