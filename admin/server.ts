import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderBrandedHtml } from "../server/src/branding.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envFile = path.resolve(__dirname, "..", ".env");
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // Missing or unreadable .env is fine; defaults apply.
  }
}

const app = express();
const port = Number(process.env.ADMIN_PORT || 4002);
const hostApi = process.env.HOST_ADMIN_API || "";
const localApi = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(hostApi) ? hostApi : "";
const renderAdmin = (html: string) => renderBrandedHtml(html.replace("{{HOST_ADMIN_API}}", localApi));

app.use((_req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self' http://127.0.0.1:* http://localhost:*" + (localApi ? ` ${localApi}` : ""),
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  return next();
});

// The admin panel's own CPU/RAM. Loopback-bound (see app.listen below) and only
// exposes RSS/CPU/uptime, so it needs no auth. Registered before the static
// handler so the SPA GET-fallback doesn't swallow it.
app.get("/metrics", (_req, res) => res.json(readProcessMetrics()));

// index: false only stops the "/" directory-index fallback — a literal
// GET /index.html is an exact filename match and express.static would still
// serve it raw. Register the branded route explicitly, before the static
// middleware, so it wins.
app.get("/index.html", (_req, res) =>
  fs.promises
    .readFile(path.join(__dirname, "public", "index.html"), "utf8")
    .then((html) => res.type("html").send(renderAdmin(html))),
);
app.use(express.static(path.join(__dirname, "public"), { index: false }));
app.use((req, res, next) => {
  if (req.method === "GET") {
    return fs.promises
      .readFile(path.join(__dirname, "public", "index.html"), "utf8")
      .then((html) => res.type("html").send(renderAdmin(html)));
  }
  return next();
});

export const adminServer = app.listen(port, "127.0.0.1", () => {
  console.log(`Gallery admin panel: http://127.0.0.1:${port}`);
});

let lastCpu = process.cpuUsage();
let lastCpuTime = process.hrtime.bigint();

// ponytail: cpu% is a per-request delta — two concurrent pollers corrupt each
// other's window; upgrade to an in-process 1s sampler if multiple admins watch
// at once. (Duplicated in server/src/routes/admin.ts — kept local to avoid
// coupling admin/ to server internals.)
function readProcessMetrics() {
  const cpu = process.cpuUsage();
  const now = process.hrtime.bigint();
  const cpuMicros = cpu.user + cpu.system - (lastCpu.user + lastCpu.system);
  const elapsedMicros = Number(now - lastCpuTime) / 1000;
  lastCpu = cpu;
  lastCpuTime = now;
  const mem = process.memoryUsage();
  return {
    cpuPercent: elapsedMicros > 0 ? Math.round((cpuMicros / elapsedMicros) * 1000) / 10 : 0,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    uptime: process.uptime(),
  };
}
