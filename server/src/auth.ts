import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { adminPassword, adminUsername, jwtExpiresIn, jwtSecret, production } from "./config.js";
import { getAllowedDevice, getUserById, recordSecurityEvent } from "./repositories.js";
import type { AuthUser, DbUser } from "./types.js";

export type RateBucket = {
  count: number;
  resetAt: number;
};

// Enough for every address a home server legitimately sees at once, small
// enough that a full map is a few MB.
export const maxRateBuckets = 20_000;

/**
 * Fixed-window counter shared by every limiter (API, login, device requests,
 * album joins, security-event throttles). Increments the bucket for `key` and
 * reports whether it is still under `max`.
 *
 * The map is bounded by O(1) eviction of the oldest entry, never by a scan. It
 * used to sweep expired entries whenever it held more than 10k, which was the
 * wrong shape twice over: with a 15-minute window nothing was expired yet, so
 * the scan freed nothing, and it then ran again on the next request. A
 * key-space flood (rotating IPv6 addresses, a fresh username per login attempt)
 * therefore made every later request pay for the flood.
 * ponytail: fixed window, so a burst can straddle the boundary — swap for a
 * sliding window if that ever matters.
 */
export function consumeRateSlot(buckets: Map<string, RateBucket>, key: string, windowMs: number, max: number) {
  const now = Date.now();
  const existing = buckets.get(key);
  // A Map iterates in insertion order, so the first key is the oldest bucket —
  // the one closest to expiring anyway. Only a new key can grow the map.
  if (!existing && buckets.size >= maxRateBuckets) {
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) buckets.delete(oldest);
  }
  const bucket = existing && existing.resetAt > now ? existing : { count: 0, resetAt: now + windowMs };
  bucket.count += 1;
  buckets.set(key, bucket);
  return { allowed: bucket.count <= max, resetAt: bucket.resetAt };
}

/**
 * The identity every per-IP limiter counts against.
 *
 * IPv4 is the address itself. IPv6 is truncated to its /64, because one
 * connection is handed 2^64 of those: counting the full address lets a single
 * client mint a fresh budget for every request it makes. Only limiter keys use
 * this — what gets recorded and shown (security events, contributor addresses)
 * stays the exact address.
 */
export function rateLimitKey(req: Request) {
  return ipRateKey(req.ip || req.socket.remoteAddress || "unknown");
}

export function ipRateKey(address: string) {
  // Strip the brackets, an interface zone, and the IPv4-mapped prefix: those
  // are all the same host written differently, and must not be three budgets.
  const clean = address.replace(/^\[|\]$/g, "").split("%")[0].replace(/^::ffff:/i, "");
  if (!clean.includes(":")) return clean;
  const [head, tail] = clean.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? headGroups
      : [...headGroups, ...Array(Math.max(8 - headGroups.length - tailGroups.length, 0)).fill("0"), ...tailGroups];
  return (
    groups
      .slice(0, 4)
      .map((group) => group.toLowerCase().replace(/^0+(?=.)/, "") || "0")
      .join(":") + "::/64"
  );
}

const loginAttempts = new Map<string, RateBucket>();

// Invalidates admin tokens whenever the admin credentials change.
const adminTokenFingerprint = crypto
  .createHash("sha256")
  .update(`${adminUsername}:${adminPassword}`)
  .digest("hex")
  .slice(0, 16);

export function signUserToken(user: DbUser) {
  return jwt.sign(
    {
      sub: user.id,
      username: user.username,
      role: "user",
      tv: Number(user.tokenVersion || 0),
    },
    jwtSecret,
    {
      algorithm: "HS256",
      expiresIn: jwtExpiresIn as jwt.SignOptions["expiresIn"],
    },
  );
}

export function signAdminToken() {
  return jwt.sign({ sub: "admin", username: adminUsername, role: "admin", pv: adminTokenFingerprint }, jwtSecret, {
    algorithm: "HS256",
    expiresIn: jwtExpiresIn as jwt.SignOptions["expiresIn"],
  });
}

export function requireUser(req: Request, res: Response, next: NextFunction) {
  const decoded = verifyRequestToken(req);
  if (decoded && decoded.role === "user") {
    const user = getUserById(decoded.id);
    if (!user || Number(user.tokenVersion || 0) !== decoded.tokenVersion) {
      return res.status(401).json({ error: "Session expired. Sign in again." });
    }
    req.auth = { id: decoded.id, username: decoded.username, role: "user" };
    req.user = user;
    return next();
  }
  // Read-only fallback: the media cookie authorizes GETs (thumbnails, files,
  // listings) so browser-native src/href URLs work and stay cacheable.
  const cookie = mediaCookieAuth(req);
  if (cookie) {
    const user = getUserById(cookie.userId);
    if (user && Number(user.tokenVersion || 0) === cookie.tokenVersion) {
      req.auth = { id: user.id, username: user.username, role: "user" };
      req.user = user;
      return next();
    }
  }
  return res.status(401).json({ error: "Authentication required." });
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const decoded = verifyRequestToken(req);
  if (!decoded || decoded.role !== "admin" || decoded.adminFingerprint !== adminTokenFingerprint) {
    return res.status(401).json({ error: "Admin authentication required." });
  }
  req.auth = { id: decoded.id, username: decoded.username, role: "admin" };
  return next();
}

type DecodedToken = AuthUser & {
  tokenVersion: number;
  adminFingerprint: string;
};

/* ---------- media cookie ----------
 * Browser <img>/<video> tags cannot attach Authorization headers, which forced
 * the web app to fetch every thumbnail into a blob on every render. A scoped
 * HttpOnly cookie (role "media", bound to the device id and tokenVersion)
 * authorizes read-only GETs instead, so plain src URLs work and the browser
 * HTTP cache holds the bytes. Mutations still require the bearer token.
 */

const MEDIA_COOKIE = "galleryMediaAuth";
const MEDIA_COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

export function setMediaCookie(res: Response, user: DbUser, deviceId: string) {
  const token = jwt.sign(
    { sub: user.id, username: user.username, role: "media", dev: deviceId, tv: Number(user.tokenVersion || 0) },
    jwtSecret,
    { algorithm: "HS256", expiresIn: jwtExpiresIn as jwt.SignOptions["expiresIn"] },
  );
  res.cookie(MEDIA_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: production,
    path: "/api",
    maxAge: MEDIA_COOKIE_MAX_AGE_MS,
  });
}

export function clearMediaCookie(res: Response) {
  res.clearCookie(MEDIA_COOKIE, { path: "/api" });
}

// Verified media-cookie claims for a read-only GET, or null.
export function mediaCookieAuth(
  req: Request,
): { userId: string; username: string; deviceId: string; tokenVersion: number } | null {
  if (req.method !== "GET") return null;
  const raw = readCookie(req, MEDIA_COOKIE);
  if (!raw) return null;
  try {
    const decoded = jwt.verify(raw, jwtSecret, {
      algorithms: ["HS256"],
      maxAge: jwtExpiresIn as jwt.VerifyOptions["maxAge"],
    }) as jwt.JwtPayload;
    if (decoded.role !== "media" || typeof decoded.sub !== "string" || typeof decoded.dev !== "string") {
      return null;
    }
    return {
      userId: decoded.sub,
      username: typeof decoded.username === "string" ? decoded.username : "",
      deviceId: decoded.dev,
      tokenVersion: Number(decoded.tv || 0),
    };
  } catch {
    return null;
  }
}

// Tiny on purpose — cookie-parser would be a dependency for one cookie.
function readCookie(req: Request, name: string) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

export function verifyRequestToken(req: Request): DecodedToken | null {
  const header = req.header("authorization") || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!bearer) {
    return null;
  }
  try {
    const decoded = jwt.verify(bearer, jwtSecret, {
      algorithms: ["HS256"],
      maxAge: jwtExpiresIn as jwt.VerifyOptions["maxAge"],
    }) as jwt.JwtPayload;
    if (typeof decoded.sub !== "string" || typeof decoded.username !== "string") {
      return null;
    }
    if (decoded.role !== "user" && decoded.role !== "admin") {
      return null;
    }
    return {
      id: decoded.sub,
      username: decoded.username,
      role: decoded.role,
      tokenVersion: Number(decoded.tv || 0),
      adminFingerprint: typeof decoded.pv === "string" ? decoded.pv : "",
    };
  } catch {
    return null;
  }
}

export function timingSafeEqualStrings(a: string, b: string) {
  const digestA = crypto.createHash("sha256").update(a).digest();
  const digestB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

const blockedDeviceLog = new Map<string, RateBucket>();
const adminBlockedLog = new Map<string, RateBucket>();

// A max of 1 per window means "log at most once per key per ttl", so a request
// flood cannot turn into a security-event write flood.
function throttle(log: Map<string, RateBucket>, key: string, ttlMs: number) {
  return consumeRateSlot(log, key, ttlMs, 1).allowed;
}

export function requireAllowedDevice(req: Request, res: Response, next: NextFunction) {
  // <img>/<video> requests cannot send X-Device-Id either — the media cookie
  // carries the device id it was issued to, and that device is re-checked
  // against the allowlist on every request.
  const deviceId = String(req.header("x-device-id") || "").trim() || mediaCookieAuth(req)?.deviceId || "";
  if (!isValidDeviceId(deviceId) || !getAllowedDevice(deviceId)) {
    logBlockedDevice(req, deviceId);
    return res.status(403).json({ error: "Device is not allowed." });
  }
  return next();
}

// Records at most one event per ip+device per 10 minutes.
function logBlockedDevice(req: Request, deviceId: string) {
  const key = `${rateLimitKey(req)}:${deviceId}`;
  if (!throttle(blockedDeviceLog, key, 10 * 60 * 1000)) return;
  recordSecurityEvent("device-blocked", req, "Request from a device that is not allowed.");
}

export function requireHttpsInProduction(req: Request, res: Response, next: NextFunction) {
  if (!production) return next();
  if (isLocalRequest(req)) return next();
  // req.secure honors X-Forwarded-Proto only for peers matched by the
  // "trust proxy" setting (loopback), so remote clients cannot spoof it.
  if (req.secure) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    return next();
  }
  return res.status(403).json({ error: "HTTPS is required." });
}

export function isValidDeviceId(value: string) {
  return /^[A-Za-z0-9._:-]{16,128}$/.test(value);
}

export function loginRateLimit(req: Request, res: Response, next: NextFunction) {
  const remote = rateLimitKey(req);
  const username = String(req.body?.username || "")
    .trim()
    .toLowerCase()
    .slice(0, 64);
  const key = `${remote}:${username}`;
  if (!consumeRateSlot(loginAttempts, key, 15 * 60 * 1000, 10).allowed) {
    return res.status(429).json({ error: "Too many login attempts. Try again later." });
  }
  return next();
}

export function localOnly(req: Request, res: Response, next: NextFunction) {
  if (isLocalRequest(req) && forwardedChainIsLocal(req)) {
    return next();
  }
  const key = rateLimitKey(req);
  if (throttle(adminBlockedLog, key, 10 * 60 * 1000)) {
    recordSecurityEvent("admin-blocked", req, "Non-local request to the admin API.");
  }
  return res.status(403).json({ error: "Admin API is localhost-only." });
}

function isLocalRequest(req: Request) {
  const remote = req.socket.remoteAddress || "";
  return isLocalAddress(remote);
}

function forwardedChainIsLocal(req: Request) {
  const forwarded = String(req.header("x-forwarded-for") || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const realIp = String(req.header("x-real-ip") || "").trim();
  const addresses = realIp ? [...forwarded, realIp] : forwarded;
  return addresses.every(isLocalAddress);
}

function isLocalAddress(value: string) {
  const normalized = value.replace("::ffff:", "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}
