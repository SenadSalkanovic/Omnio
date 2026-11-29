// Self-check for shared-album access: npm run check:albums
// requireContributor is the only guard in front of people without an account —
// they reach it with a share link and a personal token. Fails if a pending or
// revoked contributor can ever get through.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";

// Must be set before config.js is loaded — it decides where the DB lives.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-albums-"));
process.env.DATA_ROOT = tempRoot;

const { db, run } = await import("./db.js");
const { requireContributor } = await import("./albumAuth.js");
const { albumIpBanned, generateToken, listContributors } = await import("./repositories.js");

const now = new Date().toISOString();
const later = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

// Real tokens, not readable stand-ins: the lookup rejects anything that is not
// generateToken() output before it reaches the database, so a fixture holding
// "token-approved" would be testing a shape the app never issues.
const tokens = new Map<string, string>();
function tokenFor(label: string) {
  const existing = tokens.get(label);
  if (existing) return existing;
  const token = generateToken();
  tokens.set(label, token);
  return token;
}

run("INSERT INTO users (id, username, passwordHash, quotaBytes, storageRoot, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  "owner-1",
  "album-check",
  "x",
  1024,
  "",
  now,
]);
run("INSERT INTO albums (id, ownerUserId, name, shareToken, joinExpiresAt, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  "album-1",
  "owner-1",
  "Trip",
  "share-token-1",
  later,
  now,
]);
for (const status of ["pending", "approved", "revoked"]) {
  run("INSERT INTO album_contributors (id, albumId, name, token, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
    `contributor-${status}`,
    "album-1",
    status,
    tokenFor(status),
    status,
    now,
  ]);
}

function albumRequest(token: string) {
  let status = 200;
  let passed = false;
  const req = {
    header: (name: string) => (name.toLowerCase() === "x-album-token" ? token : ""),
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
  requireContributor(req, res, (() => {
    passed = true;
  }) as NextFunction);
  return { passed, status, album: req.album, contributor: req.contributor };
}

const approved = albumRequest(tokenFor("approved"));
assert.equal(approved.passed, true, "an approved contributor gets in");
assert.equal(approved.album?.id, "album-1", "the album is resolved from the token, not from the request");
assert.equal(approved.contributor?.id, "contributor-approved");

// The whole point of the approval step: a token exists from the moment someone
// asks to join, and must be worthless until a human says yes.
const pending = albumRequest(tokenFor("pending"));
assert.equal(pending.passed, false, "a pending contributor must not get in before approval");
assert.equal(pending.status, 403);

const revoked = albumRequest(tokenFor("revoked"));
assert.equal(revoked.passed, false, "a revoked contributor must not get back in");
assert.equal(revoked.status, 403);

// The last one is why the shape is checked before the query: this lookup runs
// before anything is authenticated, so a header-sized string must be turned
// away without becoming a database round trip.
for (const bogus of ["", "token-unknown", "TOKEN-APPROVED", tokenFor("approved").slice(0, 42), "a".repeat(16000)]) {
  const result = albumRequest(bogus);
  assert.equal(result.passed, false, `${JSON.stringify(bogus)} must not authenticate`);
  assert.equal(result.status, 401, "an unusable token is a 401, not a 403 — there is nothing to approve");
}

// The header is trimmed on the way in, so a token that picked up whitespace in
// a share link still works.
assert.equal(albumRequest(`  ${tokenFor("approved")}  `).passed, true, "surrounding whitespace is ignored");

// The album lookup is defence in depth: foreign_keys is ON and the contributor
// row cascades with its album, so this state cannot arise through the app. Turn
// the pragma off to reach the branch anyway, or it is code nothing ever runs.
db.pragma("foreign_keys = OFF");
run("INSERT INTO album_contributors (id, albumId, name, token, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  "contributor-orphan",
  "album-deleted",
  "orphan",
  tokenFor("orphan"),
  "approved",
  now,
]);
db.pragma("foreign_keys = ON");

const orphan = albumRequest(tokenFor("orphan"));
assert.equal(orphan.passed, false, "an approved token for a missing album must not get in");
assert.equal(orphan.status, 404);

/* ---------- rejection: a ban that can be undone for one day ---------- */

const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
for (const [id, ip, decidedAt] of [
  ["contributor-rejected", "203.0.113.7", now],
  ["contributor-rejected-old", "203.0.113.8", stale],
]) {
  run(
    `INSERT INTO album_contributors (id, albumId, name, token, status, ipAddress, createdAt, decidedAt)
     VALUES (?, 'album-1', ?, ?, 'rejected', ?, ?, ?)`,
    [id, id, tokenFor(id), ip, decidedAt, decidedAt],
  );
}

const rejected = albumRequest(tokenFor("contributor-rejected"));
assert.equal(rejected.passed, false, "a rejected contributor must not get in");
assert.equal(rejected.status, 403);

const listed = listContributors("album-1").map((c) => c.id);
assert.ok(listed.includes("contributor-rejected"), "a fresh rejection stays listed so a misclick can be approved");
assert.ok(!listed.includes("contributor-rejected-old"), "after the appeal window the rejection leaves the list");

assert.equal(albumIpBanned("album-1", "203.0.113.7"), true, "a rejected address cannot ask to join again");
assert.equal(albumIpBanned("album-1", "203.0.113.8"), true, "the ban outlives the appeal window — that is the point");
assert.equal(albumIpBanned("album-1", "203.0.113.9"), false, "other addresses are untouched");
assert.equal(albumIpBanned("album-2", "203.0.113.7"), false, "the ban is scoped to the album it came from");
assert.equal(albumIpBanned("album-1", ""), false, "an unknown address is not a ban key");

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log("album access check passed");
