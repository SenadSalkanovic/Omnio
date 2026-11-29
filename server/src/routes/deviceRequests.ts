import { Router } from "express";
import {
  apiRateLimitWindowMs,
  deviceRequestMaxPendingPerIp,
  deviceRequestMaxPendingTotal,
  deviceRequestMaxPerIpWindow,
} from "../config.js";
import { consumeRateSlot, isValidDeviceId, rateLimitKey, type RateBucket } from "../auth.js";
import { one, run } from "../db.js";
import { getAllowedDevice, getDeviceRequest, recordSecurityEvent } from "../repositories.js";
import { safeDisplayName } from "../storage.js";

const requestCounters = new Map<string, RateBucket>();

export function createDeviceRequestRouter() {
  const router = Router();

  // Clients call this before anything else and stay silent until approved.
  router.get("/status", (req, res) => {
    const id = String(req.header("x-device-id") || "").trim();
    if (!isValidDeviceId(id)) {
      return res.status(400).json({ error: "Valid device ID is required." });
    }
    if (getAllowedDevice(id)) {
      return res.json({ status: "approved" });
    }
    if (getDeviceRequest(id)) {
      return res.json({ status: "pending" });
    }
    return res.json({ status: "unknown" });
  });

  router.post("/", (req, res) => {
    const id = String(req.header("x-device-id") || "").trim();
    if (!isValidDeviceId(id)) {
      return res.status(400).json({ error: "Valid device ID is required." });
    }

    if (getAllowedDevice(id)) {
      run("DELETE FROM device_requests WHERE id = ?", [id]);
      return res.json({ status: "approved" });
    }

    // Two different values on purpose: the exact address is what the admin
    // panel shows and what the pending-per-address query below counts, while
    // the limiter counts a whole IPv6 /64 as one client.
    const ipAddress = safeDisplayName(req.ip || req.socket.remoteAddress || "", "");
    if (!consumeRequestSlot(rateLimitKey(req))) {
      recordSecurityEvent("device-request-flood", req, "Too many device requests from one address.");
      return res.status(429).json({ error: "Too many device requests. Try again later." });
    }

    const existing = getDeviceRequest(id);
    if (!existing) {
      const totalPending = one<{ count: number }>("SELECT COUNT(*) AS count FROM device_requests");
      if (Number(totalPending?.count || 0) >= deviceRequestMaxPendingTotal) {
        recordSecurityEvent("device-request-flood", req, "Pending device request queue is full.");
        return res.status(429).json({ error: "Too many pending device requests. Try again later." });
      }
      const pendingForIp = one<{ count: number }>("SELECT COUNT(*) AS count FROM device_requests WHERE ipAddress = ?", [
        ipAddress,
      ]);
      if (Number(pendingForIp?.count || 0) >= deviceRequestMaxPendingPerIp) {
        recordSecurityEvent("device-request-flood", req, "Too many pending device requests from one address.");
        return res.status(429).json({ error: "Too many pending device requests from this address." });
      }
    }

    const label = safeDisplayName(req.body?.label, "Device request");
    const deviceName = safeDisplayName(req.body?.deviceName, "");
    const platform = safeDisplayName(req.body?.platform, "");
    const userAgent = safeDisplayName(req.body?.userAgent || req.header("user-agent"), "");
    const locale = safeDisplayName(req.body?.locale, "");
    const timeZone = safeDisplayName(req.body?.timeZone, "");
    const screenSize = safeDisplayName(req.body?.screenSize, "");
    const now = new Date().toISOString();
    if (existing) {
      run(
        `UPDATE device_requests
         SET label = ?, deviceName = ?, platform = ?, userAgent = ?, locale = ?,
             timeZone = ?, screenSize = ?, ipAddress = ?, lastSeenAt = ?
         WHERE id = ?`,
        [label, deviceName, platform, userAgent, locale, timeZone, screenSize, ipAddress, now, id],
      );
    } else {
      run(
        `INSERT INTO device_requests (
          id, label, deviceName, platform, userAgent, locale, timeZone,
          screenSize, ipAddress, createdAt, lastSeenAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, label, deviceName, platform, userAgent, locale, timeZone, screenSize, ipAddress, now, now],
      );
    }
    return res.status(202).json({ status: "pending" });
  });

  return router;
}

function consumeRequestSlot(key: string) {
  return consumeRateSlot(requestCounters, key, apiRateLimitWindowMs, deviceRequestMaxPerIpWindow).allowed;
}
