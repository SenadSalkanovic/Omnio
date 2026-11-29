// Linux deployment checks, separate from the portable API suite. Requires installed bwrap.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") throw new Error("This check requires Linux and bwrap.");
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const unit of ["oblaknest-share.service", "oblaknest-share-cleanup.service"])
  assert.match(await fs.readFile(path.join(repo, "deploy/temporary-share", unit), "utf8"), /^Environment=OPENSSL_CONF=\/dev\/null$/m);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "oblaknest-share-runtime-"));
const hostApi = net.createServer((socket) => socket.end());
let reader;
try {
  execFileSync(process.execPath, [path.join(repo, "scripts/build-temporary-share.mjs")], {
    cwd: repo,
    stdio: "inherit",
  });
  const rootfs = path.join(temp, "rootfs");
  execFileSync(process.execPath, [path.join(repo, "scripts/stage-share-runtime.mjs"), rootfs], {
    cwd: repo,
    stdio: "inherit",
  });
  const published = path.join(temp, "published");
  await fs.mkdir(published);
  await fs.writeFile(path.join(published, "copy.txt"), "synthetic copy");
  const secret = path.join(temp, "private-sentinel.txt");
  await fs.writeFile(secret, "synthetic private data outside the sandbox");
  hostApi.listen(0, "127.0.0.1");
  await once(hostApi, "listening");
  const port = hostApi.address().port;
  await fs.mkdir(path.join(rootfs, "shares/published"));
  await fs.writeFile(
    path.join(rootfs, "app/probe.mjs"),
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import net from 'node:net';
    assert.equal(await fs.readFile('/shares/published/copy.txt','utf8'), 'synthetic copy');
    for (const file of ${JSON.stringify([secret, path.join(repo, ".env"), path.join(repo, "data/gallery.sqlite"), "/shares/staging"])}) await assert.rejects(fs.access(file));
    await assert.rejects(fs.writeFile('/shares/published/write.txt','forbidden'));
    await assert.rejects(fs.writeFile('/app/write.txt','forbidden'));
    await new Promise((resolve,reject)=>{
      const socket=net.createConnection({host:'127.0.0.1',port:${port}});
      socket.on('connect',()=>{socket.destroy();reject(new Error('Host API reachable'));});
      socket.on('error',resolve);
      socket.setTimeout(1000,()=>{socket.destroy();resolve();});
    });
    console.log('Read-only sandbox: copies readable; private data hidden; writes and host network denied.');
  `,
  );
  execFileSync(
    "bwrap",
    [
      "--ro-bind",
      rootfs,
      "/",
      "--ro-bind",
      published,
      "/shares/published",
      "--unshare-all",
      "--die-with-parent",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--setenv",
      "OPENSSL_CONF",
      "/dev/null",
      "/runtime/bin/node",
      "/app/probe.mjs",
    ],
    { stdio: "inherit", timeout: 10_000 },
  );

  // Exercise the production entry point with a real inherited listening FD, as systemd supplies it.
  const socket = path.join(temp, "reader.sock");
  reader = spawn(
    "systemd-socket-activate",
    [
      "--now",
      `--listen=${socket}`,
      `--setenv=SHARE_ROOT=${rootfs}/shares`,
      `--setenv=SHARE_WEB_ROOT=${repo}/temporary-share/public`,
      "--setenv=SHARE_ORIGIN=https://share.test",
      process.execPath,
      path.join(repo, "build/temporary-share/server.mjs"),
    ],
    { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "inherit"] },
  );
  await Promise.race([
    once(reader.stdout, "data"),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Reader did not accept socket activation")), 5000).unref(),
    ),
  ]);
  async function request(ip) {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { socketPath: socket, path: "/", headers: { Host: "share.test", "X-Share-Client-IP": ip } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
    });
  }
  assert.equal(await request("127.0.0.1"), 200);
  assert.equal(await request("spoofed-ip"), 403);
  console.log("Production reader: inherited Unix socket and trusted-proxy checks passed.");
} finally {
  if (reader && reader.exitCode === null && reader.signalCode === null) {
    reader.kill("SIGTERM");
    await once(reader, "exit");
  }
  hostApi.close();
  await fs.rm(temp, { recursive: true, force: true });
}
