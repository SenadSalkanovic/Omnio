import { payloadFromHandle } from "./fileCipher.js";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import bcrypt from "bcryptjs";
import {
  openRegularFile,
  readShareManifest,
  shareFilePattern,
  shareIdForToken,
  shareFileKey,
  shareIdPattern,
} from "./temporaryShareFiles.js";

type Options = { root: string; origin: string; webRoot: string; proxySocket?: boolean };
const windowMs = 15 * 60 * 1000;

// Pure, local limiter: importing the app's auth module would also open its private database.
function ipKey(address: string) {
  const clean = address.replace(/^::ffff:/i, "");
  if (!clean.includes(":")) return clean;
  const [head, tail] = clean.split("::");
  const first = head ? head.split(":") : [];
  const last = tail ? tail.split(":") : [];
  const groups =
    tail === undefined ? first : [...first, ...Array(Math.max(8 - first.length - last.length, 0)).fill("0"), ...last];
  return (
    groups
      .slice(0, 4)
      .map((group) => group.replace(/^0+(?=.)/, "").toLowerCase() || "0")
      .join(":") + "::/64"
  );
}

export async function createTemporaryShareServer(options: Options) {
  const origin = new URL(options.origin);
  const key = crypto.randomBytes(32); // A reader restart intentionally asks visitors to unlock again.
  const assets = new Map(
    await Promise.all(
      [
        ["/", "index.html", "text/html; charset=utf-8"],
        ["/app.js", "app.js", "text/javascript; charset=utf-8"],
        ["/style.css", "style.css", "text/css; charset=utf-8"],
      ].map(
        async ([url, file, type]) =>
          [url, { body: await fsp.readFile(path.join(options.webRoot, file)), type }] as const,
      ),
    ),
  );
  const buckets = new Map<string, { count: number; until: number }>();
  const downloads = new Map<string, number>();
  let activeDownloads = 0;
  let activePasswords = 0;

  function consume(id: string, max: number) {
    const now = Date.now();
    const existing = buckets.get(id);
    if (!existing && buckets.size >= 20_000) {
      // Reject rather than evict live bans when an attacker rotates keys.
      const oldest = buckets.keys().next().value;
      if (oldest === undefined || buckets.get(oldest)!.until > now) return false;
      buckets.delete(oldest);
    }
    const bucket = existing && existing.until > now ? existing : { count: 0, until: now + windowMs };
    if (existing && existing.until <= now) buckets.delete(id);
    bucket.count++;
    buckets.set(id, bucket);
    return bucket.count <= max;
  }

  function json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  function session(req: IncomingMessage, id: string) {
    const name = `__Host-oblakshare-${id}`;
    const cookie =
      String(req.headers.cookie || "")
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(name + "="))
        ?.slice(name.length + 1) || "";
    if (cookie.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}$/.test(cookie)) return null;
    const [encrypted, iv, tag] = cookie.split(".").map((part) => Buffer.from(part, "base64url"));
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      const value = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8"));
      return value.id === id && Number.isSafeInteger(value.expiresAt) && value.expiresAt > Date.now()
        ? { ...value, cookie }
        : null;
    } catch {
      return null;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src blob:; media-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; worker-src 'none'",
    );
    if (req.headers.host !== origin.host) return json(res, 421, { error: "Invalid host." });
    const clientIp = options.proxySocket
      ? String(req.headers["x-share-client-ip"] || "")
      : req.socket.remoteAddress || "";
    if ((options.proxySocket && req.socket.remoteAddress) || !isIP(clientIp))
      return json(res, 403, { error: "Trusted proxy required." });
    const ip = ipKey(clientIp);
    if (!consume(`requests:${ip}`, 1500)) {
      res.setHeader("Retry-After", "900");
      return json(res, 429, { error: "Too many requests. Try again later." });
    }
    const url = new URL(req.url || "/", origin);
    if (url.origin !== origin.origin || url.search || /%|\\/.test(url.pathname))
      return json(res, 404, { error: "Not found." });
    const asset = assets.get(url.pathname);
    if (asset && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "Content-Type": asset.type, "Content-Length": asset.body.length });
      return res.end(req.method === "HEAD" ? undefined : asset.body);
    }
    if (req.headers["sec-fetch-site"] === "cross-site")
      return json(res, 403, { error: "Cross-site request rejected." });
    if (req.method === "POST" && url.pathname === "/unlock") {
      if (
        req.headers.origin !== origin.origin ||
        !String(req.headers["content-type"] || "").startsWith("application/json")
      )
        return json(res, 403, { error: "Invalid origin or content type." });
      if (!consume(`passwords:${ip}`, 10)) {
        res.setHeader("Retry-After", "900");
        return json(res, 429, { error: "Too many password attempts. Try again later." });
      }
      if (activePasswords >= 2) return json(res, 503, { error: "Server busy. Try again later." });
      activePasswords++;
      try {
        let length = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 4096) {
            json(res, 413, { error: "Request too large." });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        let body: { token?: unknown; password?: unknown };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(res, 400, { error: "Invalid request." });
        }
        if (
          !body ||
          typeof body.token !== "string" ||
          typeof body.password !== "string" ||
          Buffer.byteLength(body.password) > 72
        )
          return json(res, 400, { error: "Invalid request." });
        let id: string;
        try {
          id = shareIdForToken(body.token);
        } catch {
          return json(res, 403, { error: "Link or password is invalid, revoked or expired." });
        }
        const manifest = await readShareManifest(options.root, id).catch(() => null);
        // Do the same expensive verification for a missing token; don't expose its existence.
        const dummyHash = "$2b$12$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
        const valid = await bcrypt.compare(body.password, manifest?.passwordHash || dummyHash);
        const current = await readShareManifest(options.root, id).catch(() => null);
        if (
          !valid ||
          !manifest ||
          !current ||
          manifest.passwordHash !== current.passwordHash ||
          current.expiresAt <= Date.now()
        )
          return json(res, 403, { error: "Link or password is invalid, revoked or expired." });
        const shareKey = current.encrypted ? await shareFileKey(body.password, id) : undefined;
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
        const payload = JSON.stringify({ id, expiresAt: current.expiresAt, shareKey: shareKey?.toString("base64url") });
        const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
        const signed = [encrypted, iv, cipher.getAuthTag()].map((part) => part.toString("base64url")).join(".");
        res.setHeader(
          "Set-Cookie",
          `__Host-oblakshare-${id}=${signed}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(0, Math.floor((current.expiresAt - Date.now()) / 1000))}`,
        );
        return json(res, 200, { id, expiresAt: current.expiresAt });
      } finally {
        activePasswords--;
      }
    }
    const match = /^\/shares\/([a-f0-9]{64})(?:\/files\/([a-f0-9-]{36})(\/preview)?)?$/.exec(url.pathname);
    if (!match || !["GET", "HEAD"].includes(req.method || "")) return json(res, 404, { error: "Not found." });
    const [, id, fileId, previewPdf] = match;
    if (!shareIdPattern.test(id)) return json(res, 404, { error: "Not found." });
    const grant = session(req, id);
    if (!grant) return json(res, 401, { error: "Unlock this share first." });
    const manifest = await readShareManifest(options.root, id).catch(() => null);
    if (!manifest || manifest.expiresAt <= Date.now() || grant.expiresAt !== manifest.expiresAt)
      return json(res, 410, { error: "Share expired or revoked." });
    if (!fileId)
      return json(res, 200, {
        expiresAt: manifest.expiresAt,
        items: manifest.items.map(({ id, name, size }) => ({ id, name, size })),
      });
    const item = manifest.items.find((item) => item.id === fileId);
    if (!item || !shareFilePattern.test(fileId)) return json(res, 404, { error: "File not found." });
    if (activeDownloads >= 16 || (downloads.get(grant.cookie) || 0) >= 4)
      return json(res, 429, { error: "Too many simultaneous downloads." });
    activeDownloads++;
    downloads.set(grant.cookie, (downloads.get(grant.cookie) || 0) + 1);
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let file: Awaited<ReturnType<typeof payloadFromHandle>> | undefined;
    try {
      if (manifest.encrypted && typeof grant.shareKey !== "string")
        return json(res, 401, { error: "Unlock this share first." });
      file = await payloadFromHandle(
        await openRegularFile(options.root, `published/${id}/${fileId}.bin`),
        manifest.encrypted ? Buffer.from(grant.shareKey, "base64url") : undefined,
      );
      if (file.size !== item.size) return json(res, 410, { error: "File unavailable." });
      if (previewPdf) {
        let signature = "";
        if (file.size >= 5)
          for await (const bytes of file.bytes(0, 4)) signature += Buffer.from(bytes).toString("ascii");
        if (signature !== "%PDF-") return json(res, 415, { error: "Only PDF preview is supported." });
      }
      let start = 0,
        end = item.size - 1;
      const range = req.headers.range;
      if (range) {
        const parsed = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (parsed && (parsed[1] || parsed[2])) {
          start = parsed[1] ? Number(parsed[1]) : Math.max(item.size - Number(parsed[2]), 0);
          end = !parsed[1] || !parsed[2] ? item.size - 1 : Math.min(Number(parsed[2]), item.size - 1);
        } else start = -1;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start >= item.size ||
          end < start
        ) {
          res.setHeader("Content-Range", `bytes */${item.size}`);
          return json(res, 416, { error: "Invalid range." });
        }
        res.setHeader("Content-Range", `bytes ${start}-${end}/${item.size}`);
      }
      const stop = () => {
        if (!stopped) {
          stopped = true;
          res.destroy();
        }
      };
      // Unlink alone does not stop an already-open file descriptor on Linux.
      let checking = false;
      timer = setInterval(() => {
        if (checking) return;
        checking = true;
        void readShareManifest(options.root, id)
          .then((current) => {
            if (current.expiresAt !== manifest.expiresAt || current.expiresAt <= Date.now()) stop();
          }, stop)
          .finally(() => {
            checking = false;
          });
      }, 250);
      deadline = setTimeout(stop, Math.max(0, manifest.expiresAt - Date.now()));
      const current = await readShareManifest(options.root, id).catch(() => null);
      if (!current || current.expiresAt <= Date.now()) return json(res, 410, { error: "Share expired or revoked." });
      const filename = encodeURIComponent(item.name).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16)}`,
      );
      if (previewPdf) {
        // Native PDF viewers supply their own UI scripts; only a verified PDF gets this policy.
        res.setHeader(
          "Content-Security-Policy",
          "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        );
      }
      res.writeHead(range ? 206 : 200, {
        "Content-Type": previewPdf ? "application/pdf" : "application/octet-stream",
        "Content-Disposition": `${previewPdf ? "inline" : "attachment"}; filename="download"; filename*=UTF-8''${filename}`,
        "Accept-Ranges": "bytes",
        "Content-Length": Math.max(0, end - start + 1),
      });
      if (req.method === "HEAD" || !item.size) {
        res.end();
        return;
      }
      await pipeline(file.bytes(start, end), res);
    } catch {
      if (!res.headersSent) json(res, 410, { error: "File unavailable." });
      else res.destroy();
    } finally {
      if (timer) clearInterval(timer);
      if (deadline) clearTimeout(deadline);
      await file?.close().catch(() => undefined);
      activeDownloads--;
      const count = (downloads.get(grant.cookie) || 1) - 1;
      if (count) downloads.set(grant.cookie, count);
      else downloads.delete(grant.cookie);
    }
  }
  const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "Request failed." });
      else res.destroy();
    });
  });
  server.maxConnections = 128;
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  return server;
}
