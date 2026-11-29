// Self-check for the request guards: npm run check:auth
// Fails if the admin API stops being localhost-only, if a password change stops
// revoking existing sessions, if a device id filter widens, if a rate limiter
// stops limiting (or starts counting a whole IPv6 range as many clients), if
// stored media can be served inline as a document, or if the constant-time
// compare starts throwing on mismatched lengths.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, RequestHandler, Response } from "express";
// Type-only, so it is erased and cannot load auth.js before DATA_ROOT is set.
import type { RateBucket } from "./auth.js";

// Must be set before config.js is loaded — it decides where the DB lives.
// localOnly writes a security event when it rejects, so this needs a real (but
// throwaway) database. Every import below is dynamic for the same reason: a
// static one would hoist above this line and point config at the real data dir.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-auth-"));
process.env.DATA_ROOT = tempRoot;

const { run } = await import("./db.js");
const { jwtSecret } = await import("./config.js");
const { getUserById } = await import("./repositories.js");
const {
  consumeRateSlot,
  ipRateKey,
  isValidDeviceId,
  localOnly,
  maxRateBuckets,
  mediaCookieAuth,
  requireAdmin,
  requireUser,
  setMediaCookie,
  signAdminToken,
  signUserToken,
  timingSafeEqualStrings,
} = await import("./auth.js");
const { inlineContentType } = await import("./storage.js");
const bcrypt = (await import("bcryptjs")).default;
const express = (await import("express")).default;
const { createAdminRouter } = await import("./routes/admin.js");
const { createAuthRouter } = await import("./routes/auth.js");

/* ---------- localOnly ----------
 * The only thing keeping device approval and user creation off the network.
 */

// One request through the middleware, shaped like the real thing: localOnly
// reads req.socket.remoteAddress (NOT req.ip, so a header cannot move it), and
// recordSecurityEvent reads req.ip, the headers and the path on rejection.
function adminRequest(remoteAddress: string, headers: Record<string, string> = {}) {
  let status = 200;
  let passed = false;
  const lookup = (name: string) => headers[name.toLowerCase()] || "";
  const req = {
    ip: remoteAddress,
    socket: { remoteAddress },
    originalUrl: "/admin-api/users",
    path: "/admin-api/users",
    header: lookup,
  } as unknown as Request;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  localOnly(req, res, (() => {
    passed = true;
  }) as NextFunction);
  return { passed, status };
}

for (const local of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]) {
  assert.equal(adminRequest(local).passed, true, `${local} is the machine the server runs on`);
}

// An absent X-Forwarded-For passes ([].every() is true) — that is a direct
// local request with no proxy in front, which is the normal admin case.
assert.equal(adminRequest("127.0.0.1", {}).passed, true, "a direct local request needs no forwarding headers");

for (const remote of ["192.168.1.5", "10.0.0.7", "8.8.8.8", "::ffff:192.168.1.5", ""]) {
  const result = adminRequest(remote);
  assert.equal(result.passed, false, `${remote || "(empty)"} is not local`);
  assert.equal(result.status, 403);
}

// Anything a stranger can put in a header must be rejected, however it is
// dressed up. Mirrors the hostile cases in origins.ts.
for (const spoofed of ["127.0.0.1.attacker.example", "localhost.attacker.example", "notlocalhost", "127.0.0.2"]) {
  assert.equal(adminRequest(spoofed).passed, false, `${spoofed} must not read as local`);
}

// A local socket with a non-local hop in the chain is a proxied stranger.
const spoofedChains: Record<string, string>[] = [
  { "x-forwarded-for": "8.8.8.8" },
  { "x-forwarded-for": "127.0.0.1, 8.8.8.8" },
  { "x-forwarded-for": "8.8.8.8, 127.0.0.1" },
  { "x-real-ip": "8.8.8.8" },
  { "x-forwarded-for": "127.0.0.1", "x-real-ip": "8.8.8.8" },
];
for (const headers of spoofedChains) {
  const result = adminRequest("127.0.0.1", headers);
  assert.equal(result.passed, false, `a non-local hop in ${JSON.stringify(headers)} must be rejected`);
  assert.equal(result.status, 403);
}

assert.equal(
  adminRequest("127.0.0.1", { "x-forwarded-for": "127.0.0.1, ::1" }).passed,
  true,
  "an all-local chain is still local",
);

/* ---------- isValidDeviceId ----------
 * Feeds the rate-limit exemption in security.ts, so a widened filter hands out
 * unmetered API access.
 */

assert.equal(isValidDeviceId("a".repeat(15)), false, "15 characters is below the minimum");
assert.equal(isValidDeviceId("a".repeat(16)), true);
assert.equal(isValidDeviceId("a".repeat(128)), true);
assert.equal(isValidDeviceId("a".repeat(129)), false, "129 characters is above the maximum");
assert.equal(isValidDeviceId("aA0._:-".padEnd(20, "x")), true, "the allowed punctuation stays allowed");
for (const bad of ["a".repeat(15) + "/", "a".repeat(15) + " ", "a".repeat(15) + "%", "a".repeat(15) + "\n", ""]) {
  assert.equal(isValidDeviceId(bad), false, `${JSON.stringify(bad)} is not a valid device id`);
}

/* ---------- consumeRateSlot ---------- */

const buckets = new Map<string, RateBucket>();
const windowMs = 60_000;
for (let attempt = 1; attempt <= 3; attempt += 1) {
  assert.equal(consumeRateSlot(buckets, "key", windowMs, 3).allowed, true, `attempt ${attempt} is within the budget`);
}
const blocked = consumeRateSlot(buckets, "key", windowMs, 3);
assert.equal(blocked.allowed, false, "the fourth attempt exceeds a max of 3");
assert.ok(blocked.resetAt > Date.now(), "resetAt must be in the future so Retry-After is positive");

assert.equal(consumeRateSlot(buckets, "other", windowMs, 3).allowed, true, "buckets are per key");

// Expire the window the way the clock would.
buckets.get("key")!.resetAt = Date.now() - 1;
assert.equal(consumeRateSlot(buckets, "key", windowMs, 3).allowed, true, "a fresh window starts a fresh count");

/* ---------- bucket map growth ----------
 * A flood of one-shot keys (rotating addresses, a fresh username per login
 * attempt) must not grow the map without bound, and must not make every later
 * request walk it either.
 */

const flood = new Map<string, RateBucket>();
for (let i = 0; i < maxRateBuckets + 500; i += 1) {
  consumeRateSlot(flood, `flood-${i}`, windowMs, 3);
}
assert.ok(flood.size <= maxRateBuckets, `a key-space flood must stay bounded, got ${flood.size}`);
// Eviction is oldest-first, so the keys made most recently are the ones still
// being counted — a flood must not hand the flooder a fresh budget.
assert.ok(flood.has(`flood-${maxRateBuckets + 499}`), "the newest key survives");
assert.equal(flood.has("flood-0"), false, "the oldest key is the one evicted");

/* ---------- rateLimitKey ----------
 * One IPv6 connection is handed a /64. Counting full addresses would let it
 * mint a fresh budget per request, which is no limit at all.
 */

assert.equal(ipRateKey("203.0.113.7"), "203.0.113.7", "IPv4 is counted exactly");
assert.equal(ipRateKey("::ffff:203.0.113.7"), "203.0.113.7", "an IPv4-mapped address is the same client");
const prefix = ipRateKey("2001:db8:1:2:3:4:5:6");
for (const sibling of ["2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0db8:0001:0002::9"]) {
  assert.equal(ipRateKey(sibling), prefix, `${sibling} is the same /64 and must share one budget`);
}
for (const other of ["2001:db8:1:3::1", "2001:db8:2:2::1", "2002:db8:1:2::1"]) {
  assert.notEqual(ipRateKey(other), prefix, `${other} is a different /64`);
}
assert.equal(ipRateKey("[2001:db8:1:2::1]"), prefix, "brackets are not a second budget");
assert.equal(ipRateKey("2001:db8:1:2::1%eth0"), prefix, "a zone id is not a second budget");

/* ---------- inlineContentType ----------
 * The stored mimeType is the uploader's word, and ingest classifies by
 * extension too: `evil.dng` declaring text/html is accepted as a photo. Served
 * inline with that type it is a document on this origin — and two of them
 * (html + js) satisfy CSP script-src 'self'. Only real media may be named.
 */

for (const media of ["image/jpeg", "image/webp", "video/mp4", "audio/mpeg", "image/x-adobe-dng"]) {
  assert.equal(inlineContentType(media), media, `${media} is media and stays itself`);
}
for (const hostile of [
  "text/html",
  "text/javascript",
  "application/javascript",
  "image/svg+xml",
  "image/svg",
  "text/html; charset=utf-8",
  "",
  null,
]) {
  assert.equal(
    inlineContentType(hostile),
    "application/octet-stream",
    `${JSON.stringify(hostile)} must never be served inline as itself`,
  );
}

/* ---------- timingSafeEqualStrings ----------
 * crypto.timingSafeEqual throws on buffers of different lengths; this only
 * survives a length mismatch because it sha256s both sides first. Drop the
 * hashing and every wrong-length password becomes a 500 instead of a 401.
 */

assert.equal(timingSafeEqualStrings("hunter2", "hunter2"), true);
assert.equal(timingSafeEqualStrings("hunter2", "hunter3"), false);
assert.equal(timingSafeEqualStrings("short", "a much longer secret"), false, "a length mismatch must not throw");
assert.equal(timingSafeEqualStrings("", ""), true);
assert.equal(timingSafeEqualStrings("", "x"), false);

/* ---------- requireUser ----------
 * The gate every media request passes through, by bearer token or by the
 * read-only media cookie.
 */

const userId = "auth-check-user";
run("INSERT INTO users (id, username, passwordHash, quotaBytes, storageRoot, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  userId,
  "auth-check",
  "x",
  1024,
  "",
  new Date().toISOString(),
]);
const user = getUserById(userId);
assert.ok(user, "fixture user must exist");

function apiRequest(options: { token?: string; cookie?: string; method?: string }) {
  let status = 200;
  let passed = false;
  const req = {
    method: options.method || "GET",
    ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" },
    originalUrl: "/api/media",
    path: "/api/media",
    headers: { cookie: options.cookie || "" },
    header: (name: string) =>
      name.toLowerCase() === "authorization" && options.token ? `Bearer ${options.token}` : "",
  } as unknown as Request;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  requireUser(req, res, (() => {
    passed = true;
  }) as NextFunction);
  return { passed, status };
}

const token = signUserToken(user);
assert.equal(apiRequest({ token }).passed, true, "a freshly signed token authenticates");
assert.equal(apiRequest({}).status, 401, "no credentials at all is a 401");
assert.equal(apiRequest({ token: "garbage" }).passed, false, "a malformed token is refused");
assert.equal(
  apiRequest({ token: jwt.sign({ sub: userId, username: "auth-check", role: "user", tv: 0 }, "not-the-secret") })
    .passed,
  false,
  "a token signed with the wrong secret is refused",
);

// The media cookie: browser <img>/<video> cannot send an Authorization header,
// so a scoped HttpOnly cookie authorizes read-only GETs instead.
let cookie = "";
setMediaCookie(
  {
    cookie(name: string, value: string) {
      cookie = `${name}=${value}`;
      return this;
    },
  } as unknown as Response,
  user,
  "device-0123456789abcdef",
);
assert.ok(cookie.startsWith("galleryMediaAuth="), "setMediaCookie must write the cookie the reader looks for");

assert.equal(apiRequest({ cookie }).passed, true, "the media cookie authorizes a GET");
assert.equal(apiRequest({ cookie, method: "POST" }).passed, false, "the media cookie must never authorize a mutation");

// readCookie is hand-rolled (cookie-parser would be a dependency for one
// cookie), so the parsing edges are worth pinning.
assert.equal(apiRequest({ cookie: `theme=dark; ${cookie}` }).passed, true, "found when it is not the first cookie");
assert.equal(apiRequest({ cookie: `${cookie}; theme=dark` }).passed, true, "found when it is not the last cookie");
assert.equal(apiRequest({ cookie: `   ${cookie}` }).passed, true, "leading whitespace is trimmed");
assert.equal(
  apiRequest({ cookie: cookie.replace("galleryMediaAuth=", "galleryMediaAuthExtra=") }).passed,
  false,
  "a cookie whose name merely starts with the real one must not match",
);
assert.equal(
  mediaCookieAuth({ method: "GET", headers: {} } as unknown as Request),
  null,
  "no cookie header, no claims",
);

/* ---------- session revocation ----------
 * The promise is "changing your password signs every device out". It lives in
 * one tokenVersion comparison per path and nothing else enforces it.
 */

run("UPDATE users SET tokenVersion = 1 WHERE id = ?", [userId]);

const revoked = apiRequest({ token });
assert.equal(revoked.passed, false, "a tokenVersion bump revokes the bearer token");
assert.equal(revoked.status, 401);
assert.equal(apiRequest({ cookie }).passed, false, "a tokenVersion bump revokes the media cookie too");

// A token minted after the bump works again — revocation is per version, not a
// permanent lockout.
assert.equal(apiRequest({ token: signUserToken(getUserById(userId)!) }).passed, true, "signing in again works");

/* ---------- requireAdmin ----------
 * Admin tokens additionally carry a fingerprint of the current admin
 * credentials, so changing them invalidates every token already issued.
 */

function adminApiRequest(adminToken: string) {
  let passed = false;
  let status = 200;
  const req = {
    method: "GET",
    ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" },
    originalUrl: "/admin-api/users",
    path: "/admin-api/users",
    headers: {},
    header: (name: string) => (name.toLowerCase() === "authorization" && adminToken ? `Bearer ${adminToken}` : ""),
  } as unknown as Request;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  requireAdmin(req, res, (() => {
    passed = true;
  }) as NextFunction);
  return { passed, status };
}

assert.equal(adminApiRequest(signAdminToken()).passed, true, "the current admin token is accepted");
assert.equal(adminApiRequest("").status, 401, "no token is a 401");
assert.equal(
  adminApiRequest(signUserToken(getUserById(userId)!)).passed,
  false,
  "a user token must not reach the admin API",
);
assert.equal(
  adminApiRequest(
    jwt.sign({ sub: "admin", username: "admin", role: "admin", pv: "stale-fingerprint" }, jwtSecret, {
      algorithm: "HS256",
      expiresIn: "1d",
    }),
  ).passed,
  false,
  "an admin token minted against different credentials is refused",
);

/* ---------- first login ----------
 * An admin-created password is temporary: it may prove possession once, but
 * it must never mint a normal user session that the admin could also use.
 */

const app = express();
app.use(express.json());
app.use("/api", createAuthRouter());
app.use("/admin-api", createAdminRouter({ single: () => ((_req, _res, next) => next()) as RequestHandler }));
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}`;

run("UPDATE users SET passwordHash = ? WHERE id = ?", [await bcrypt.hash("existing-private-password", 12), userId]);
const existingUserLogin = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "auth-check", password: "existing-private-password" }),
});
assert.equal(existingUserLogin.status, 200, "existing default-zero users must continue to sign in normally");

const weakTemporaryPassword = await fetch(`${baseUrl}/admin-api/users`, {
  method: "POST",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ username: "weak-first-login", password: "short7", quotaBytes: 1024 }),
});
assert.equal(weakTemporaryPassword.status, 400, "temporary passwords must contain at least eight characters");

const bcryptBoundary = "a".repeat(72);
const truncatedTemporaryPassword = await fetch(`${baseUrl}/admin-api/users`, {
  method: "POST",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ username: "truncated-temporary", password: `${bcryptBoundary}x`, quotaBytes: 1024 }),
});
assert.equal(truncatedTemporaryPassword.status, 400, "admin-created temporary passwords must not be truncated");

const boundaryUser = await fetch(`${baseUrl}/admin-api/users`, {
  method: "POST",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ username: "bcrypt-boundary", password: bcryptBoundary, quotaBytes: 1024 }),
});
assert.equal(boundaryUser.status, 201, "a non-truncated 72-byte temporary password is valid");

const truncatedPrivatePassword = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    username: "bcrypt-boundary",
    password: bcryptBoundary,
    newPassword: `${bcryptBoundary}x`,
  }),
});
assert.equal(
  truncatedPrivatePassword.status,
  400,
  "bcrypt-truncated strings must not pass as different private passwords",
);

const concurrentUser = await fetch(`${baseUrl}/admin-api/users`, {
  method: "POST",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ username: "concurrent-first-login", password: "temporary-race", quotaBytes: 1024 }),
});
assert.equal(concurrentUser.status, 201, "concurrent login fixture creation must succeed");

const concurrentStatuses = await Promise.all(
  ["private-password-one", "private-password-two"].map(async (newPassword) => {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "concurrent-first-login", password: "temporary-race", newPassword }),
    });
    return response.status;
  }),
);
assert.deepEqual(
  concurrentStatuses.sort(),
  [200, 409],
  "only one concurrent completion may replace the temporary password",
);

const created = await fetch(`${baseUrl}/admin-api/users`, {
  method: "POST",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "temporary-pass", quotaBytes: 1024 }),
});
assert.equal(created.status, 201, "admin fixture creation must succeed");
const createdBody = (await created.json()) as { user: { id: string } };

const firstLogin = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "temporary-pass" }),
});
const firstLoginBody = (await firstLogin.json()) as { passwordChangeRequired?: boolean; token?: string };
assert.equal(firstLogin.status, 409, "a temporary password must require replacement before login");
assert.equal(firstLoginBody.passwordChangeRequired, true);
assert.equal(firstLoginBody.token, undefined, "a temporary password must not mint a normal session");

const unchangedPassword = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    username: "first-login",
    password: "temporary-pass",
    newPassword: "temporary-pass",
  }),
});
assert.equal(unchangedPassword.status, 400, "the final password must differ from the one the admin knew");

const weakPassword = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "temporary-pass", newPassword: "short7" }),
});
assert.equal(weakPassword.status, 400, "the final password must contain at least eight characters");

const changedPassword = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    username: "first-login",
    password: "temporary-pass",
    newPassword: "private-password",
  }),
});
const changedPasswordBody = (await changedPassword.json()) as { token?: string };
assert.equal(changedPassword.status, 200, "choosing a private password completes the first login");
assert.ok(changedPasswordBody.token, "the completed first login returns a normal session");

const oldPasswordLogin = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "temporary-pass" }),
});
assert.equal(oldPasswordLogin.status, 401, "the admin-known temporary password stops working");

const privatePasswordLogin = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "private-password" }),
});
assert.equal(privatePasswordLogin.status, 200, "the user-chosen password works normally afterward");

const weakReset = await fetch(`${baseUrl}/admin-api/users/${createdBody.user.id}`, {
  method: "PATCH",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ password: "short7" }),
});
assert.equal(weakReset.status, 400, "admin reset passwords must contain at least eight characters");

const truncatedReset = await fetch(`${baseUrl}/admin-api/users/${createdBody.user.id}`, {
  method: "PATCH",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ password: `${bcryptBoundary}x` }),
});
assert.equal(truncatedReset.status, 400, "admin reset passwords must not be truncated by bcrypt");

const reset = await fetch(`${baseUrl}/admin-api/users/${createdBody.user.id}`, {
  method: "PATCH",
  headers: { Authorization: `Bearer ${signAdminToken()}`, "Content-Type": "application/json" },
  body: JSON.stringify({ password: "reset-password" }),
});
assert.equal(reset.status, 200, "admin password reset fixture must succeed");

const revokedByAdminReset = await fetch(`${baseUrl}/api/me`, {
  headers: { Authorization: `Bearer ${changedPasswordBody.token}` },
});
assert.equal(revokedByAdminReset.status, 401, "admin reset must revoke the session issued before it");

const resetLogin = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "reset-password" }),
});
const resetLoginBody = (await resetLogin.json()) as { passwordChangeRequired?: boolean; token?: string };
assert.equal(resetLogin.status, 409, "an admin reset must require another private password");
assert.equal(resetLoginBody.passwordChangeRequired, true);
assert.equal(resetLoginBody.token, undefined, "an admin-known reset password must not mint a normal session");

const completedReset = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    username: "first-login",
    password: "reset-password",
    newPassword: "final-private-password",
  }),
});
assert.equal(completedReset.status, 200, "the user can replace an admin reset password");

const rejectedResetPassword = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "reset-password" }),
});
assert.equal(rejectedResetPassword.status, 401, "the admin-known reset password stops working after replacement");

const finalPrivateLogin = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "first-login", password: "final-private-password" }),
});
assert.equal(finalPrivateLogin.status, 200, "the final private password works normally");

await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log("auth check passed");
