import type { NextFunction, Request, Response } from "express";
import { apiRateLimitMaxRequests, apiRateLimitWindowMs, production } from "./config.js";
import { consumeRateSlot, isValidDeviceId, mediaCookieAuth, rateLimitKey, type RateBucket } from "./auth.js";
import {
  getAllowedDevice,
  getContributorByToken,
  getUserById,
  reserveUploadBytes,
  usageForUser,
} from "./repositories.js";

const apiRateBuckets = new Map<string, RateBucket>();

export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  // Kept local on purpose: the admin panel has its own copy so that a
  // static-file server never has to import this module (and with it the DB).
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    production ? "connect-src 'self'" : "connect-src 'self' http://127.0.0.1:* http://localhost:*",
    "media-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(production ? ["upgrade-insecure-requests"] : []),
  ].join("; ");

  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (req.path.startsWith("/api") || req.path.startsWith("/admin-api")) {
    res.setHeader("Cache-Control", "no-store");
  }
  return next();
}

export function apiRateLimit(req: Request, res: Response, next: NextFunction) {
  // CORS preflights cannot carry X-Device-Id by spec; counting them lets a
  // browser gallery burn the per-IP budget and 429 an approved device.
  if (req.method === "OPTIONS") {
    return next();
  }
  // Approved devices are exempt: gallery browsing fires one request per
  // thumbnail, so a shared NAT IP would burn the per-IP budget instantly.
  // Unauthenticated and unknown-device traffic stays limited.
  //
  // The cookie fallback is not an extra: <img>/<video> cannot set headers, so
  // every thumbnail arrives with the media cookie and no X-Device-Id — which
  // is the exact traffic the exemption exists for, and which it therefore
  // never covered. Same resolution as requireAllowedDevice, which re-checks
  // the id against the allowlist on the very next middleware anyway.
  const deviceId = String(req.header("x-device-id") || "").trim() || mediaCookieAuth(req)?.deviceId || "";
  if (isValidDeviceId(deviceId) && getAllowedDevice(deviceId)) {
    return next();
  }
  // Approved album contributors browse many files per album view, so reading
  // an album is exempt. Two limits on that exemption, because a contributor is
  // a stranger from the internet and not a device an admin approved by hand:
  // it covers only the shared-album routes, and only reads — uploads stay
  // metered. getContributorByToken rejects anything that is not token-shaped
  // before it reaches the database.
  const albumToken = String(req.header("x-album-token") || "").trim();
  if (
    albumToken &&
    (req.method === "GET" || req.method === "HEAD") &&
    req.originalUrl.startsWith("/api/share/") &&
    getContributorByToken(albumToken)?.status === "approved"
  ) {
    return next();
  }
  const key = rateLimitKey(req);
  const { allowed, resetAt } = consumeRateSlot(apiRateBuckets, key, apiRateLimitWindowMs, apiRateLimitMaxRequests);
  if (!allowed) {
    res.setHeader("Retry-After", Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)));
    return res.status(429).json({ error: "Too many requests. Try again later." });
  }
  return next();
}

// Checks AND reserves the declared upload size before multer streams the body
// to disk, so a huge request cannot fill the volume first and two concurrent
// uploads cannot both fit into the same free space. Check and reserve run in
// one synchronous step, which is what makes them atomic here. The exact check
// still runs after the upload; the slack covers multipart framing overhead.
// Album uploads (including from external contributors) bill the album owner.
export function quotaPrecheck(req: Request, res: Response, next: NextFunction) {
  const ownerId = req.album?.ownerUserId || req.auth?.id || "";
  const user = getUserById(ownerId);
  if (!user) {
    return res.status(404).json({ error: "User not found." });
  }
  const contentLength = Number(req.header("content-length") || 0);
  // Without a length there is nothing to reserve, so the upload would slip
  // past the gate. Every client sends one for a file body.
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    return res.status(411).json({ error: "Content-Length is required for uploads." });
  }
  const usage = usageForUser(user.id);
  if (usage.usedBytes + contentLength > Number(user.quotaBytes) + 1024 * 1024) {
    return res.status(413).json({ error: "Storage quota exceeded.", usage });
  }
  // 'close' fires on a finished response and on an aborted one, so a dropped
  // connection cannot leak the reservation.
  res.once("close", reserveUploadBytes(user.id, contentLength));
  req.uploadReservedBytes = contentLength;
  return next();
}

// Usage with this request's own reservation taken back out. The reservation
// above stays live for the whole request, and usageForUser counts live
// reservations — so a handler that adds its file.size on top bills the same
// upload twice and rejects any file larger than half the free space. Other
// requests' reservations still count, which is the point of reserving.
export function usageBesidesThisUpload(req: Request, userId: string) {
  const usage = usageForUser(userId);
  return { ...usage, usedBytes: Math.max(0, usage.usedBytes - (req.uploadReservedBytes || 0)) };
}
